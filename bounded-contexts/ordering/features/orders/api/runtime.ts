import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import {
  observeBuyerOrderCleanupAuthority,
  type BuyerOrderCleanupAuthorityInput,
  type OrderCleanupAuthorityObservation,
  type OrderingInventoryCleanupAuthorityCapability,
} from "./cleanup-authority";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type { EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import type { MarketplaceOfferAcceptedPayload } from "@chase-sets/event-core";
import {
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import type { SourceCommitPosition } from "@chase-sets/http/responses";
import { createNoopNotificationOutbox, type NotificationOutbox } from "@chase-sets/outbound-messaging";
import {
  buildPackagePlan,
  defaultPostagePolicy,
  type PackagePlan,
  type PostagePolicy,
  type ProductMeasureSnapshot,
} from "@chase-sets/product-measures";
import { createId } from "@chase-sets/primitives/typed-ids";
import { normalizeAddressSnapshot, type AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import type { ProductKey } from "@chase-sets/primitives/catalog-identity";
import type { AccountId, CatalogItemId, OrderId } from "@chase-sets/primitives/typed-ids";
import type { ListingEvidenceSnapshot, ListingPhotoDelivery } from "../../../support/request-support/listing-evidence";
import {
  addMoneyAmounts,
  applyBasisPointsToMoneyAmount,
  centsToMoneyAmount,
  compareMoneyAmounts,
  moneyToCents,
  subtractNonNegativeMoneyAmounts,
  sumMoneyAmounts,
} from "@chase-sets/primitives/money";
import {
  OrderingDomainError,
  buildDemandSignature,
  ensurePositiveInteger,
  normalizeMoneyAmount,
  type OrderLineId,
  type OrderSourceType,
  type OrderStatus,
  type ShippingOption,
} from "../domain/common";
import {
  assertSupplyAvailable,
  calculateOrderFulfillmentEconomics,
  quoteMarketplaceSalesFeeFromSnapshot,
  resolveStartedPaymentDeadline,
  resolveTerminalPaymentFailureDeadline,
  type MarketplaceDemand,
  type MarketplaceSupplyCandidate,
  type MarketplaceSupplyFeeLock,
  type ShippingQuotePolicy,
} from "../domain/policies";
import {
  getPendingPaymentOrderPastDeadline,
  getPurchase,
  getPurchaseListSummary,
  getSale,
  getSaleListSummary,
  listAcceptedOfferOrders,
  listPendingPaymentOrdersPastDeadline,
  listPurchases,
  listSales,
} from "../read-model/queries";
import { buildOrderingOrderProjectionHandlers } from "../read-model/projection";
import { buildOrderingReputationProjectionHandlers } from "../integrations/reputation/reputation-projection";
import {
  getOrderingOrderDeliverySummary,
  getOrderingOrderReviewOpportunity,
} from "../integrations/reputation/reputation-queries";
import {
  buildOrderingTransactionalEmailProjectionHandlers,
  ORDERING_TRANSACTIONAL_EMAIL_PROJECTION,
} from "../integrations/transactional-email/transactional-email-projector";
import { getCardVariants } from "../integrations/catalog/card-variant";
import { listOrderingSupplyCandidates } from "../integrations/supply/supply-queries";
import {
  explainUnavailableCommittedListing,
  getOrderingSupplyCandidateByListingId,
} from "../integrations/supply/supply-queries";
import {
  applyPurchaseLimitAvailability,
  assertPlanPurchaseLimits,
  claimPlanPurchaseLimitUsage,
  listingPurchaseLimitReachedReason,
  planHasAccountScopedPurchaseLimits,
  releasePurchaseLimitClaimsForOrder,
} from "./purchase-limits";
import {
  decideOrderingOrder,
  evolveOrderingOrder,
  initialOrderingOrderState,
  type OrderingOrderCommand,
  type OrderingOrderEvent,
  type OrderingOrderState,
} from "../domain/domain";
import type { ShippingRates } from "../domain/shipping-rates";
import { createFulfillmentDeliveryPromise } from "../domain/fulfillment-delivery-promise";
import { quoteAuthenticityCheckFee, type AuthenticityCheckFeeQuote } from "../domain/authenticity-check-fee";
import type { AuthenticityFeePolicyResolver } from "./authenticity-fee-policy-resolver";
import {
  decideSellerCapacitySignal,
  evolveSellerCapacitySignal,
  initialSellerCapacitySignalState,
  type SellerCapacitySignalEvent,
} from "../domain/seller-capacity-signal";
import {
  backfillSellerOpenOrderClaims as backfillSellerOpenOrderClaimsLedger,
  claimSellerOrderCapacity,
  loadSellerOpenOrderCount,
  reconcileSellerOrderCapacity,
  type SellerOrderCapacityGroup,
} from "./order-capacity";
import { createLostDisputeCancellation } from "./lost-dispute-cancellation";
import { createRefundedOrderCancellation } from "./refunded-order-cancellation";
import { createInterruptedOrderRelease } from "./interrupted-order-release";
import {
  claimCheckoutListingQuantities,
  moveOfferListingQuantitiesToOrders,
  releaseListingQuantityClaims,
} from "./listing-quantity-claims";
import {
  bestDemandPlans,
  demandAllocations,
  fitsStock,
  type DemandAllocation,
  type DemandPlan,
  type OpenDemand,
} from "../domain/demand-plans";
import { orderAddressKey } from "./order-grouping";
import { orderedCheckoutLines, type AskedCheckoutLine, type OrderedCheckoutLine } from "./ordered-lines";
import {
  claimOrderSource,
  completeOrderSourceClaim,
  getOrderSourceClaim,
  compensatePendingOrderSourceClaim,
  finishOrderSourceCompensation,
  interruptedOrderCreationAfterSeconds,
  lockPendingOrderSourceClaim,
  orderCreationInProgressMessage,
  renewOrderSourceClaim,
  type OrderSourceClaim,
} from "./order-source-claims";

const sellerOrderCapacityReachedReason = "Seller has reached their Order Capacity limit.";

export type TaxDestinationAddress = AddressSnapshot;

export type TaxQuote = Readonly<{
  taxableAmount: string;
  taxAmount: string;
  jurisdictionCountry: string;
  jurisdictionState: string | null;
  rateBps: number;
  itemTaxable: boolean;
  shippingTaxable: boolean;
  marketplaceCheckoutFeeTaxable: boolean;
  providerName: string;
  providerQuoteReference: string | null;
  quotedAt: string;
}>;

export type TaxQuoteResolver = Readonly<{
  quoteTax(
    input: Readonly<{
      buyerAccountId: string;
      sellerAccountId: string;
      currencyCode: "usd";
      destinationAddress: TaxDestinationAddress;
      itemSubtotalAmount: string;
      shippingAmount: string;
      marketplaceCheckoutFeeAmount?: string | null;
    }>,
  ): Promise<TaxQuote>;
}>;

export type PostagePolicyResolver = (effectiveAt?: string) => Promise<PostagePolicy>;

const defaultPostagePolicyResolver: PostagePolicyResolver = async () => defaultPostagePolicy;

const zeroTaxQuoteResolver: TaxQuoteResolver = {
  async quoteTax(input) {
    return {
      taxableAmount: "0.00",
      taxAmount: "0.00",
      jurisdictionCountry: input.destinationAddress.country.trim().toUpperCase(),
      jurisdictionState: input.destinationAddress.state.trim().toUpperCase() || null,
      rateBps: 0,
      itemTaxable: false,
      shippingTaxable: false,
      marketplaceCheckoutFeeTaxable: false,
      providerName: "ordering-zero-tax",
      providerQuoteReference: null,
      quotedAt: new Date().toISOString(),
    };
  },
};

function normalizeSweepNow(now?: string | Date) {
  if (!now) {
    return new Date().toISOString();
  }
  return typeof now === "string" ? now : now.toISOString();
}

function isPaymentDeadlineRaceProgression(error: unknown) {
  return (
    error instanceof OrderingDomainError &&
    error.message === "Payment-deadline cancellation requires a pending-payment order."
  );
}

async function getOrderPurchaseLimitReleaseInput(db: PgTransactionalPool, orderId: string) {
  const [orderResult, linesResult] = await Promise.all([
    db.query<{
      source_type: string;
      source_reference_id: string | null;
      buyer_account_id: string;
    }>(
      `SELECT source_type, source_reference_id, buyer_account_id
       FROM ordering_order_pages
       WHERE order_id = $1`,
      [orderId],
    ),
    db.query<{ listing_id: string }>(
      `SELECT listing_id
       FROM ordering_order_line_pages
       WHERE order_id = $1`,
      [orderId],
    ),
  ]);
  const order = orderResult.rows[0];
  if (!order) {
    return null;
  }

  return {
    ...order,
    lines: linesResult.rows,
  };
}

type OrderRuntimeDeps = Readonly<{
  eventStore: EventStore & Partial<Pick<PostgresEventStore, "appendToStreamInTransaction" | "readStreamInTransaction">>;
  checkpointStore: ProjectionCheckpointStore;
  db: PgTransactionalPool;
  shippingQuotePolicy: ShippingQuotePolicy;
  postagePolicyResolver?: PostagePolicyResolver;
  shippingRatesResolver: () => Promise<ShippingRates>;
  taxQuoteResolver?: TaxQuoteResolver;
  notificationOutbox?: NotificationOutbox;
  authenticityFeePolicyResolver?: AuthenticityFeePolicyResolver;
  /** Absent when the host does not mount Checkout: then no hold counts as the checkout's own. */
  checkoutHoldReader?: CheckoutHoldReader;
  /** Absent when the host does not mount Checkout: then a checkout is its first buyer's. */
  checkoutBuyerReader?: CheckoutBuyerReader;
  /** Required host capability; see `OrderingServiceOptions`. */
  inventoryCleanupAuthority: OrderingInventoryCleanupAuthorityCapability;
  /** Where Listing photos are served from now; absent leaves order photo galleries empty. */
  listingPhotoDelivery?: ListingPhotoDelivery;
}>;

export type CheckoutOrderLineSnapshot = Readonly<{
  listingId: string | null;
  cartLineId: string | null;
  catalogItemId: string;
  productId: string;
  itemTitle: string;
  itemSubtitle: string | null;
  selectedOptions: readonly { dimensionId: string; optionId: string }[];
  productSummary: string | null;
  quantity: number;
  fulfillmentMode?: "optimize" | "locked-listing";
  lockedListingId?: string | null;
  sellerPreferenceId?: string | null;
  availabilityState?: "available" | "unavailable" | "changed" | "waiting-for-supply";
}>;

export type CheckoutInventoryReservationInput = Readonly<{
  holdId: string;
  sellerAccountId: string;
  inventoryItemId: string;
  quantity: number;
}>;

/**
 * Reads the unexpired holds a checkout has now, from Checkout's own record. A checkout that is not this
 * buyer's, has another source, was cancelled or already has its orders has none.
 */
export type CheckoutHoldReader = (
  checkout: Readonly<{
    checkoutSessionId: string;
    buyerAccountId: string;
    sourceType: "cart-checkout" | "buy-now";
  }>,
) => Promise<readonly CheckoutInventoryReservationInput[]>;

/** Reads whose checkout this is, from Checkout's own record; null when it knows none by this id. */
export type CheckoutBuyerReader = (checkoutSessionId: string) => Promise<string | null>;

export type CheckoutShippingAddressSnapshot = TaxDestinationAddress;

type SellerOrderDraft = Readonly<{
  sellerAccountId: string;
  sellerDisplayName: string | null;
  sourceType: OrderSourceType;
  sourceReferenceId: string | null;
  shippingOption: ShippingOption;
  itemSubtotalAmount: string;
  shippingBaseAmount: string;
  shippingDiscountAmount: string;
  shippingAllowanceAmount: string;
  shippingOverageAmount: string;
  sellerShippingPayoutAmount: string;
  protectionAmount: string;
  protectionAllowanceAmount: string;
  protectionOverageAmount: string;
  shippingChargeAmount: string;
  shippingPlanSnapshot: PackagePlan;
  shippingRates: ShippingRates;
  salesTaxAmount: string;
  totalAmount: string;
  taxQuote: TaxQuote;
  shippingOriginSnapshot: AddressSnapshot;
  lines: ReadonlyArray<{
    lineId: OrderLineId;
    listingId: string;
    inventoryItemId: string;
    catalogItemId: CatalogItemId;
    productId: ProductKey;
    itemTitle: string;
    itemSubtitle: string | null;
    selectedOptions: { dimensionId: string; optionId: string }[];
    productSummary: string | null;
    productMeasureSnapshot: ProductMeasureSnapshot | null;
    gradedCard: MarketplaceSupplyCandidate["gradedCard"];
    unitPriceAmount: string;
    quantity: number;
    lineTotalAmount: string;
    marketplaceSalesFeePercentageBps: number;
    marketplaceSalesFeeFixedAmount: string;
    marketplaceSalesFeeCapAmount: string | null;
    marketplaceSalesFeeUnitAmount: string;
    marketplaceSalesFeeTotalAmount: string;
    sellerNetUnitAmount: string;
    sellerNetTotalAmount: string;
    listingEvidenceSnapshot?: ListingEvidenceSnapshot | null;
    termsScheduleId: string | null;
    termsAgreementId: string | null;
    termsResolvedAt: string;
    shippingAllowancePercentageBps: number;
  }>;
  reservations: ReadonlyArray<{
    reservationRequestId: string;
    inventoryItemId: string;
    quantity: number;
    holdId?: string | null;
  }>;
}>;

type CheckoutPlan = Readonly<{
  /** The accepted Offers these Orders are for. */
  offerIds?: readonly string[];
  orderDrafts: readonly SellerOrderDraft[];
  totalAmount: bigint;
  itemSubtotalAmount: bigint;
  orderCount: number;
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
  /**
   * The authenticity-check opt-in offer (m109): null when the
   * checkout has more than one seller group (single-seller only in v1) or
   * the policy resolver is not wired; otherwise a quote that may itself be
   * `eligible: false` when the order value is below the opt-in threshold.
   */
  authenticityCheckOffer: AuthenticityCheckFeeQuote | null;
}>;

type OrderingCommitMetadata = Readonly<{
  commitPosition?: string;
  commitEventIds?: readonly string[];
  commitPositions?: readonly SourceCommitPosition[];
}>;

export type CheckoutOrders = Readonly<{
  orderIds: readonly OrderId[];
  /** The checkout's lines these orders hold, and how many copies; missing when nobody recorded them. */
  orderedLines?: readonly OrderedCheckoutLine[];
}>;

export type OrderingOrderCreationResult = CheckoutOrders &
  Readonly<{
    /**
     * Seller accounts whose order group was dropped from this plan because
     * they were at Order Capacity (m127) when the plan-stage claim
     * ran. Empty in the common case (no cap set, or capacity available).
     */
    rejectedSellerAccountIds: readonly string[];
  }> &
  OrderingCommitMetadata;

export type ReconcileOrderPaymentBeforeDeadline = (
  order: Readonly<{ orderId: string; buyerAccountId: string; paymentId?: string }>,
  context: EventStoreContext,
) => Promise<"captured" | "not-captured" | "capture-not-recorded" | "payment-open" | "processor-unreachable">;

export type OrderingOrderServices = Readonly<{
  commandHandler: CommandHandler<OrderingOrderCommand, OrderingOrderState, OrderingOrderEvent>;
  createOrdersFromCheckout: (
    params: Readonly<{
      buyerAccountId: AccountId;
      checkoutSessionId: string;
      sourceType: "cart-checkout" | "buy-now";
      shippingOption: ShippingOption;
      shippingAddress: CheckoutShippingAddressSnapshot;
      lines: readonly CheckoutOrderLineSnapshot[];
      optimizationGoal?: "lowest-total" | "fewest-shipments";
      fulfillmentPreviewRevision?: string | null;
      acknowledgedMaterialChanges?: boolean;
      customerAccountIsGuest?: boolean;
      orderIdsOverride?: readonly OrderId[];
      /**
       * The buyer's authenticity-check opt-in (m109), carrying the
       * quote fingerprint they last saw at checkout. Ordering
       * re-resolves the policy and recomputes the fee live against the
       * actual committed order value; a fingerprint mismatch rejects the
       * whole checkout submission with `authenticity_fee_quote_stale`
       * rather than silently freezing a different amount.
       */
      authenticityCheckOptIn?: Readonly<{ selected: true; quoteFingerprint: string }> | null;
    }>,
    context: EventStoreContext,
  ) => Promise<OrderingOrderCreationResult>;
  previewCheckoutFulfillment: (
    params: Readonly<{
      buyerAccountId: AccountId;
      checkoutSessionId: string;
      sourceType: "cart-checkout" | "buy-now";
      shippingOption: ShippingOption;
      shippingAddress?: CheckoutShippingAddressSnapshot | null;
      lines: readonly CheckoutOrderLineSnapshot[];
      optimizationGoal?: "lowest-total" | "fewest-shipments";
      /** When true, the delivery estimate reflects the facility inspection allowance (m109). */
      authenticityCheckOptIn?: boolean;
    }>,
  ) => Promise<CheckoutFulfillmentPreview>;
  /** The orders this buyer's checkout already became; none while they are still being created. */
  findCheckoutOrders: (
    params: Readonly<{
      buyerAccountId: AccountId;
      checkoutSessionId: string;
      sourceType: "cart-checkout" | "buy-now";
    }>,
  ) => Promise<CheckoutOrders>;
  createOrdersFromAcceptedOffer: (
    params: Readonly<{
      offerId: string;
      buyerAccountId: AccountId;
      sellerAccountId: AccountId;
      listingId: string;
      inventoryItemId: string;
      listingVersion: number;
      catalogItemId: string;
      productId: string;
      itemTitle: string;
      itemSubtitle: string | null;
      selectedOptions: { dimensionId: string; optionId: string }[];
      productSummary: string | null;
      priceAmount: string;
      marketplaceSalesFeePercentageBps: number;
      marketplaceSalesFeeFixedAmount: string;
      marketplaceSalesFeeCapAmount: string | null;
      marketplaceSalesFeeUnitAmount: string;
      sellerNetUnitAmount: string;
      termsScheduleId: string | null;
      termsAgreementId: string | null;
      termsResolvedAt: string;
      feeQuoteFingerprint: string;
      listingEvidencePolicyId: string | null;
      listingEvidencePolicyVersion: number | null;
      listingEvidencePolicyHash: string;
      listingEvidenceSnapshot: MarketplaceOfferAcceptedPayload["listingEvidenceSnapshot"];
      shippingAllowancePercentageBps?: number;
      shippingDestinationSnapshot: AddressSnapshot;
      quantityRequested: number;
      orderIdsOverride?: readonly OrderId[];
    }>,
    context: EventStoreContext,
  ) => Promise<OrderingOrderCreationResult>;
  createOrdersFromAcceptedOfferBatch: (
    params: Readonly<{
      acceptanceBatchId: string;
      offers: readonly Readonly<{
        offerId: string;
        buyerAccountId: AccountId;
        sellerAccountId: AccountId;
        listingId: string;
        inventoryItemId: string;
        listingVersion: number;
        catalogItemId: string;
        productId: string;
        itemTitle: string;
        itemSubtitle: string | null;
        selectedOptions: { dimensionId: string; optionId: string }[];
        productSummary: string | null;
        priceAmount: string;
        marketplaceSalesFeePercentageBps: number;
        marketplaceSalesFeeFixedAmount: string;
        marketplaceSalesFeeCapAmount: string | null;
        marketplaceSalesFeeUnitAmount: string;
        sellerNetUnitAmount: string;
        shippingAllowancePercentageBps?: number;
        shippingDestinationSnapshot: AddressSnapshot;
        termsScheduleId: string | null;
        termsAgreementId: string | null;
        termsResolvedAt: string;
        feeQuoteFingerprint: string;
        listingEvidencePolicyId: string | null;
        listingEvidencePolicyVersion: number | null;
        listingEvidencePolicyHash: string;
        listingEvidenceSnapshot: MarketplaceOfferAcceptedPayload["listingEvidenceSnapshot"];
        quantityRequested: number;
      }>[];
    }>,
    context: EventStoreContext,
  ) => Promise<{ orderIds: readonly OrderId[] }>;
  cancelPurchase: (
    params: Readonly<{ orderId: string; buyerAccountId: string }>,
    context: EventStoreContext,
  ) => Promise<{ orderId: string; version: number }>;
  cancelSale: (
    params: Readonly<{ orderId: string; sellerAccountId: string }>,
    context: EventStoreContext,
  ) => Promise<{ orderId: string; version: number }>;
  recordPaymentDeadlineStarted: (
    params: Readonly<{
      paymentId: string;
      orderIds: readonly string[];
      paymentMethodCategory?: string | null;
      paymentStartedAt: string;
    }>,
  ) => Promise<number>;
  recordTerminalPaymentFailureDeadline: (
    params: Readonly<{
      paymentId: string;
      orderIds: readonly string[];
      failedAt: string;
      failureCode?: string | null;
    }>,
  ) => Promise<number>;
  sweepBreachedPaymentDeadlines: (
    params: Readonly<{ now?: string | Date; limit?: number; reconcilePayment: ReconcileOrderPaymentBeforeDeadline }>,
    context: EventStoreContext,
  ) => Promise<PaymentDeadlineSweepResult>;
  /** Cancels unshipped orders whose whole payment was lost in a dispute that ended at or after `from`. */
  cancelOrdersLostInDispute: ReturnType<typeof createLostDisputeCancellation>;
  /** Cancels orders that nobody has packed yet and whose whole payment was refunded. */
  cancelOrdersRefundedInFull: ReturnType<typeof createRefundedOrderCancellation>;
  /** Releases what checkouts reserved whose order creation stopped and was never tried again. */
  releaseInterruptedOrderCreations: ReturnType<typeof createInterruptedOrderRelease>;
  listPurchases: (params: Parameters<typeof listPurchases>[1]) => ReturnType<typeof listPurchases>;
  getPurchase: (orderId: string, buyerAccountId: string) => ReturnType<typeof getPurchaseWithDeliverySummary>;
  getPurchaseListSummary: (buyerAccountId: string) => ReturnType<typeof getPurchaseListSummary>;
  listAcceptedOfferOrders: (
    params: Parameters<typeof listAcceptedOfferOrders>[1],
  ) => ReturnType<typeof listAcceptedOfferOrders>;
  listSales: (params: Parameters<typeof listSales>[1]) => ReturnType<typeof listSales>;
  getSale: (orderId: string, sellerAccountId: string) => ReturnType<typeof getSale>;
  getSaleListSummary: (sellerAccountId: string) => ReturnType<typeof getSaleListSummary>;
  /**
   * Read-only Open Order count for a seller (m127): the authoritative "N"
   * in the "N of M" Order Capacity display, counted from the Ordering claim
   * ledger. Marketplace's seller settings surface reads this cross-context
   * so the count is never derived client-side.
   */
  getSellerOpenOrderCount: (sellerAccountId: string) => Promise<number>;
  getOrderReviewOpportunity: (
    orderId: string,
    authorAccountId: string,
  ) => ReturnType<typeof getOrderingOrderReviewOpportunity>;
  /**
   * Order Capacity enforcement (m127): recomputes and, if changed,
   * signals a seller's at-capacity state. Exposed so cross-context
   * reactions (marketplace's capacity-setting changes, fulfillment's
   * dispatch-triggered release) can reconcile through the same path
   * claim/release use internally.
   */
  reconcileSellerOrderCapacitySignal: (sellerAccountId: string, context: EventStoreContext) => Promise<void>;
  /**
   * Deploy backfill (m127 item 6): idempotently seeds Open Order
   * claims from existing non-terminal, non-dispatched orders, then
   * reconciles (and signals, where already over capacity) every seller
   * touched.
   */
  backfillSellerOpenOrderClaims: (
    context: EventStoreContext,
  ) => Promise<Readonly<{ sellerAccountIds: readonly string[] }>>;
  /**
   * Read-only cleanup authority. The variant is the mount decision:
   * a host that does not mount the Inventory authority exposes no observation
   * function at all, so no route handler can exist for it.
   */
  cleanupAuthority: OrderingCleanupAuthorityServices;
  projectors: readonly ProjectionHandlerSet[];
}>;

export type OrderingCleanupAuthorityServices =
  | Readonly<{
      kind: "available";
      observeBuyerOrderCleanupAuthority: (
        input: BuyerOrderCleanupAuthorityInput,
      ) => Promise<OrderCleanupAuthorityObservation>;
    }>
  | Readonly<{ kind: "not-mounted" }>;

function maxCommitPosition(left: string | undefined, right: string | undefined) {
  if (!left) {
    return right;
  }
  if (!right) {
    return left;
  }
  return BigInt(right) > BigInt(left) ? right : left;
}

function orderingCommitMetadataFromStoredEvents(storedEvents: readonly StoredEvent[]): OrderingCommitMetadata {
  const commitEventIds = storedEvents.map((event) => String(event.eventId)).filter(Boolean);
  const maxGlobalPosition = storedEvents.reduce<string | undefined>(
    (current, event) => maxCommitPosition(current, String(event.globalPosition)),
    undefined,
  );

  if (!maxGlobalPosition) {
    return {};
  }

  return {
    commitPosition: maxGlobalPosition,
    commitEventIds,
    commitPositions: [
      {
        sourceContextName: "ordering",
        maxGlobalPosition,
        eventIds: commitEventIds,
      },
    ],
  };
}

function groupDemands(cartLines: readonly CheckoutOrderLineSnapshot[]) {
  const grouped = new Map<string, MarketplaceDemand & Readonly<{ quantity: number }>>();

  for (const line of cartLines) {
    const key = buildDemandSignature(line.productId);
    const existing = grouped.get(key);

    if (existing) {
      grouped.set(key, { ...existing, quantity: existing.quantity + line.quantity });
      continue;
    }

    grouped.set(key, {
      catalogItemId: line.catalogItemId as CatalogItemId,
      productId: line.productId as ProductKey,
      itemTitle: line.itemTitle,
      itemSubtitle: line.itemSubtitle,
      selectedOptions: line.selectedOptions,
      productSummary: line.productSummary,
      quantity: line.quantity,
    });
  }

  return [...grouped.values()];
}

function checkoutLineKey(line: CheckoutOrderLineSnapshot, index: number) {
  return line.cartLineId ?? line.lockedListingId ?? line.listingId ?? `${line.productId}:${index}`;
}

function isLockedCheckoutLine(line: CheckoutOrderLineSnapshot) {
  return line.fulfillmentMode === "locked-listing" || Boolean((line.lockedListingId ?? line.listingId)?.trim());
}

/** The units of a product that a checkout takes from any listing, refused when they cannot be met. */
function openDemand(
  demand: MarketplaceDemand,
  candidates: readonly MarketplaceSupplyCandidate[],
  locked: readonly DemandAllocation[] = [],
): OpenDemand {
  const unavailable = `Not enough active supply is available for ${demand.itemTitle}.`;
  assertSupplyAvailable(candidates, demand.quantity, unavailable);
  if (demandAllocations(demand.quantity, candidates, locked).next().done) {
    throw new OrderingDomainError(unavailable);
  }
  return { demand, candidates, locked };
}

function planShippingAllowanceBps(lines: SellerOrderDraft["lines"]) {
  const values = lines.map((line) => line.shippingAllowancePercentageBps);
  const unique = [...new Set(values)];
  if (values.length === 0) {
    return 500;
  }
  return unique.length === 1 ? (unique[0] ?? 500) : Math.min(...values);
}

function checkoutReservationKey(input: Pick<CheckoutInventoryReservationInput, "sellerAccountId" | "inventoryItemId">) {
  return `${input.sellerAccountId.trim()}|${input.inventoryItemId.trim()}`;
}

function checkoutReservationMap(reservations: readonly CheckoutInventoryReservationInput[] = []) {
  const map = new Map<string, CheckoutInventoryReservationInput[]>();
  for (const reservation of reservations) {
    const key = checkoutReservationKey(reservation);
    const existing = map.get(key) ?? [];
    existing.push(reservation);
    map.set(key, existing);
  }
  return map;
}

function consumeCheckoutReservationHoldId(
  reservations: Map<string, CheckoutInventoryReservationInput[]>,
  request: Omit<CheckoutInventoryReservationInput, "holdId">,
) {
  const key = checkoutReservationKey(request);
  const candidates = reservations.get(key);
  const index = candidates?.findIndex((reservation) => reservation.quantity === request.quantity) ?? -1;
  if (!candidates || index < 0) {
    return null;
  }

  const [reservation] = candidates.splice(index, 1);
  if (candidates.length === 0) {
    reservations.delete(key);
  }
  return reservation?.holdId ?? null;
}

/** The fees of the next `quantity` units of a listing, after the `taken` units earlier lines of the plan have. */
function allocateCandidateFeeLocks(candidate: MarketplaceSupplyCandidate, quantity: number, taken: number) {
  let skipped = taken;
  let remaining = quantity;
  const allocations: MarketplaceSupplyFeeLock[] = [];
  const feeLocks = candidate.feeLocks?.length
    ? candidate.feeLocks
    : [
        {
          unitCount: candidate.availableQuantity,
          marketplaceSalesFeeUnitAmount: candidate.marketplaceSalesFeeUnitAmount,
          sellerNetUnitAmount: candidate.sellerNetUnitAmount,
          shippingAllowancePercentageBps: candidate.shippingAllowancePercentageBps,
          termsScheduleId: candidate.termsScheduleId,
          termsAgreementId: candidate.termsAgreementId,
          termsResolvedAt: candidate.termsResolvedAt,
        },
      ];
  for (const lock of feeLocks) {
    if (remaining <= 0) break;
    const used = Math.min(lock.unitCount, skipped);
    skipped -= used;
    const unitCount = Math.min(lock.unitCount - used, remaining);
    if (unitCount > 0) allocations.push({ ...lock, unitCount });
    remaining -= unitCount;
  }
  if (remaining !== 0) {
    throw new OrderingDomainError(`Listing ${candidate.listingId} does not have enough fee-locked units.`);
  }
  return allocations;
}

function quotePlan(
  demandPlans: readonly DemandPlan[],
  shippingOption: ShippingOption,
  shippingQuotePolicy: ShippingQuotePolicy,
  postagePolicy: PostagePolicy,
  shippingRates: ShippingRates,
  priceOverrideAmount?: string,
  feeOverride?: Readonly<{
    marketplaceSalesFeePercentageBps: number;
    marketplaceSalesFeeFixedAmount: string;
    marketplaceSalesFeeCapAmount: string | null;
    marketplaceSalesFeeUnitAmount: string;
    sellerNetUnitAmount: string;
    termsScheduleId: string | null;
    termsAgreementId: string | null;
    termsResolvedAt: string;
    shippingAllowancePercentageBps?: number;
  }>,
  sourceType: OrderSourceType = "cart-checkout",
  sourceReferenceId: string | null = null,
  checkoutReservations: readonly CheckoutInventoryReservationInput[] = [],
): CheckoutPlan {
  type ItemReservation = Omit<SellerOrderDraft["reservations"][number], "holdId">;
  const availableCheckoutReservations = checkoutReservationMap(checkoutReservations);
  const unitsByListing = new Map<string, number>();
  const groupedBySellerAndOrigin = new Map<
    string,
    {
      sellerAccountId: string;
      lines: Array<SellerOrderDraft["lines"][number]>;
      reservations: Map<string, ItemReservation>;
      sellerDisplayName: string | null;
      shippingOriginSnapshot: AddressSnapshot;
      subtotalCents: bigint;
      listingIds: Set<string>;
      quantity: number;
    }
  >();

  for (const demandPlan of demandPlans) {
    for (const allocation of demandPlan.allocations) {
      const shippingOriginSnapshot = normalizeAddressSnapshot(allocation.candidate.shipFromAddress, "Shipping origin");
      const sellerGroupKey = [
        allocation.candidate.sellerAccountId,
        orderAddressKey(shippingOriginSnapshot, "Shipping origin"),
      ].join("|");
      const sellerDraft = groupedBySellerAndOrigin.get(sellerGroupKey) ?? {
        sellerAccountId: allocation.candidate.sellerAccountId,
        lines: [],
        reservations: new Map<string, ItemReservation>(),
        sellerDisplayName: allocation.candidate.sellerDisplayName,
        shippingOriginSnapshot,
        subtotalCents: 0n,
        listingIds: new Set<string>(),
        quantity: 0,
      };
      const unitPriceAmount = priceOverrideAmount ?? allocation.candidate.priceAmount;
      const earlierUnits = unitsByListing.get(allocation.candidate.listingId) ?? 0;
      unitsByListing.set(allocation.candidate.listingId, earlierUnits + allocation.quantity);
      const feeAllocations = feeOverride
        ? [
            {
              unitCount: allocation.quantity,
              marketplaceSalesFeePercentageBps: feeOverride.marketplaceSalesFeePercentageBps,
              marketplaceSalesFeeFixedAmount: feeOverride.marketplaceSalesFeeFixedAmount,
              marketplaceSalesFeeCapAmount: feeOverride.marketplaceSalesFeeCapAmount,
              marketplaceSalesFeeUnitAmount: feeOverride.marketplaceSalesFeeUnitAmount,
              sellerNetUnitAmount: feeOverride.sellerNetUnitAmount,
              shippingAllowancePercentageBps:
                feeOverride.shippingAllowancePercentageBps ?? allocation.candidate.shippingAllowancePercentageBps,
              termsScheduleId: feeOverride.termsScheduleId,
              termsAgreementId: feeOverride.termsAgreementId,
              termsResolvedAt: feeOverride.termsResolvedAt,
            },
          ]
        : allocateCandidateFeeLocks(allocation.candidate, allocation.quantity, earlierUnits);
      for (const feeAllocation of feeAllocations) {
        const feeTerms = {
          marketplaceSalesFeePercentageBps: feeAllocation.marketplaceSalesFeePercentageBps ?? 0,
          marketplaceSalesFeeFixedAmount:
            feeAllocation.marketplaceSalesFeeFixedAmount ?? feeAllocation.marketplaceSalesFeeUnitAmount,
          marketplaceSalesFeeCapAmount: feeAllocation.marketplaceSalesFeeCapAmount ?? null,
        };
        const feeQuote = quoteMarketplaceSalesFeeFromSnapshot(unitPriceAmount, feeTerms);
        if (feeQuote.marketplaceSalesFeeUnitAmount !== feeAllocation.marketplaceSalesFeeUnitAmount) {
          throw new OrderingDomainError(
            `Listing ${allocation.candidate.listingId} fee snapshot does not reproduce its locked unit fee.`,
          );
        }
        if (compareMoneyAmounts(feeQuote.marketplaceSalesFeeUnitAmount, unitPriceAmount) > 0) {
          throw cannotBeBought(sourceType, "The sales fee is more than the price.");
        }
        const lineTotalAmount = centsToMoneyAmount(moneyToCents(unitPriceAmount) * BigInt(feeAllocation.unitCount));
        const marketplaceSalesFeeTotalAmount = centsToMoneyAmount(
          moneyToCents(feeQuote.marketplaceSalesFeeUnitAmount) * BigInt(feeAllocation.unitCount),
        );
        const sellerNetTotalAmount = centsToMoneyAmount(
          moneyToCents(feeQuote.sellerNetUnitAmount) * BigInt(feeAllocation.unitCount),
        );
        sellerDraft.lines.push({
          lineId: createId("oli") as OrderLineId,
          listingId: allocation.candidate.listingId,
          inventoryItemId: allocation.candidate.inventoryItemId,
          catalogItemId: allocation.candidate.catalogItemId,
          productId: allocation.candidate.productId,
          itemTitle: allocation.candidate.itemTitle,
          itemSubtitle: allocation.candidate.itemSubtitle,
          selectedOptions: [...allocation.candidate.selectedOptions],
          productSummary: allocation.candidate.productSummary,
          productMeasureSnapshot: allocation.candidate.productMeasureSnapshot,
          gradedCard: allocation.candidate.gradedCard,
          unitPriceAmount,
          quantity: feeAllocation.unitCount,
          lineTotalAmount,
          ...feeTerms,
          marketplaceSalesFeeUnitAmount: feeQuote.marketplaceSalesFeeUnitAmount,
          marketplaceSalesFeeTotalAmount,
          sellerNetUnitAmount: feeQuote.sellerNetUnitAmount,
          sellerNetTotalAmount,
          termsScheduleId: feeAllocation.termsScheduleId,
          termsAgreementId: feeAllocation.termsAgreementId,
          termsResolvedAt: feeAllocation.termsResolvedAt,
          shippingAllowancePercentageBps: feeAllocation.shippingAllowancePercentageBps,
        });
        sellerDraft.subtotalCents += moneyToCents(lineTotalAmount);
      }
      // One reservation for each item, however many lines take it: Inventory records a return by order and item.
      const { inventoryItemId } = allocation.candidate;
      const earlier = sellerDraft.reservations.get(inventoryItemId);
      sellerDraft.reservations.set(inventoryItemId, {
        reservationRequestId: earlier?.reservationRequestId ?? createId("rsv"),
        inventoryItemId,
        quantity: (earlier?.quantity ?? 0) + allocation.quantity,
      });
      sellerDraft.sellerDisplayName = sellerDraft.sellerDisplayName ?? allocation.candidate.sellerDisplayName;
      sellerDraft.listingIds.add(allocation.candidate.listingId);
      sellerDraft.quantity += allocation.quantity;
      groupedBySellerAndOrigin.set(sellerGroupKey, sellerDraft);
    }
  }

  const orderDrafts: SellerOrderDraft[] = [];
  let totalAmount = 0n;
  let itemSubtotalAmount = 0n;

  for (const draft of groupedBySellerAndOrigin.values()) {
    const shippingAllowancePercentageBps = planShippingAllowanceBps(draft.lines);
    const draftSubtotalAmount = centsToMoneyAmount(draft.subtotalCents);
    const packagePlan = buildPackagePlan({
      shippingOption,
      itemSubtotalAmount: draftSubtotalAmount,
      postagePolicy,
      lines: draft.lines.map((line) => ({
        productId: line.productId,
        quantity: line.quantity,
        measure: line.productMeasureSnapshot,
      })),
    });
    if (packagePlan.missingProductIds.length > 0) {
      throw new OrderingDomainError("Product measurements are required before checkout can be confirmed.");
    }
    const quote = shippingQuotePolicy.quote({
      sellerAccountId: draft.sellerAccountId,
      shippingOption,
      itemSubtotalAmount: draftSubtotalAmount,
      quantity: draft.quantity,
      listingCount: draft.listingIds.size,
      packagePlan,
      shippingRates,
    });
    const shippingEconomics = calculateOrderFulfillmentEconomics({
      itemSubtotalAmount: draftSubtotalAmount,
      shippingBaseAmount: quote.baseAmount,
      shippingAllowancePercentageBps,
    });
    const orderTotalCents = draft.subtotalCents + moneyToCents(shippingEconomics.shippingChargeAmount);
    totalAmount += orderTotalCents;
    itemSubtotalAmount += draft.subtotalCents;

    orderDrafts.push({
      sellerAccountId: draft.sellerAccountId,
      sellerDisplayName: draft.sellerDisplayName,
      sourceType,
      sourceReferenceId,
      shippingOption,
      itemSubtotalAmount: draftSubtotalAmount,
      shippingBaseAmount: shippingEconomics.shippingBaseAmount,
      shippingDiscountAmount: shippingEconomics.shippingDiscountAmount,
      shippingAllowanceAmount: shippingEconomics.shippingAllowanceAmount,
      shippingOverageAmount: shippingEconomics.shippingOverageAmount,
      sellerShippingPayoutAmount: shippingEconomics.sellerShippingPayoutAmount,
      protectionAmount: shippingEconomics.protectionAmount,
      protectionAllowanceAmount: shippingEconomics.protectionAllowanceAmount,
      protectionOverageAmount: shippingEconomics.protectionOverageAmount,
      shippingChargeAmount: shippingEconomics.shippingChargeAmount,
      shippingPlanSnapshot: quote.packagePlan ?? packagePlan,
      shippingRates,
      salesTaxAmount: "0.00",
      totalAmount: centsToMoneyAmount(orderTotalCents),
      taxQuote: {
        taxableAmount: "0.00",
        taxAmount: "0.00",
        jurisdictionCountry: "US",
        jurisdictionState: null,
        rateBps: 0,
        itemTaxable: false,
        shippingTaxable: false,
        marketplaceCheckoutFeeTaxable: false,
        providerName: "not-quoted",
        providerQuoteReference: null,
        quotedAt: new Date().toISOString(),
      },
      shippingOriginSnapshot: draft.shippingOriginSnapshot,
      lines: draft.lines,
      reservations: [...draft.reservations.values()].map((reservation) => ({
        ...reservation,
        holdId: consumeCheckoutReservationHoldId(availableCheckoutReservations, {
          ...reservation,
          sellerAccountId: draft.sellerAccountId,
        }),
      })),
    });
  }

  return {
    orderDrafts: orderDrafts.sort((left, right) => left.sellerAccountId.localeCompare(right.sellerAccountId)),
    totalAmount,
    itemSubtotalAmount,
    orderCount: orderDrafts.length,
  };
}

/**
 * What stops a listing from being ordered at all. A buyer reads what to do about it; whoever looks into an
 * accepted Offer that became no Order reads why.
 */
function cannotBeBought(sourceType: OrderSourceType, why: string) {
  return new OrderingDomainError(
    sourceType === "offer-acceptance"
      ? why
      : "Nothing was ordered. This listing can't be bought right now. Choose another one, then try again.",
  );
}

/** What the seller is paid for an Order. Fees above the seller's part of it refuse the Order. */
function sellerPayoutOf(draft: SellerOrderDraft) {
  const sellerNetAmount = sumMoneyAmounts(draft.lines.map((line) => line.sellerNetTotalAmount));
  const sellerShareAmount = addMoneyAmounts(sellerNetAmount, draft.sellerShippingPayoutAmount);
  if (compareMoneyAmounts(sellerShareAmount, draft.protectionAllowanceAmount) < 0) {
    throw cannotBeBought(draft.sourceType, "The fees are more than the seller's part of the order.");
  }
  return subtractNonNegativeMoneyAmounts(sellerShareAmount, draft.protectionAllowanceAmount);
}

/**
 * Gives back what an attempt to order had claimed. When that fails, the claims are still there, so whatever stopped
 * the attempt is no longer an answer that says nothing was kept.
 */
async function giveBackClaims(compensate: () => Promise<void>, stoppedBy?: unknown) {
  const says = (error: unknown) => (error instanceof Error ? error.message : String(error));
  try {
    await compensate();
  } catch (error) {
    throw new Error(
      `Order source compensation failed${stoppedBy === undefined ? "" : ` after "${says(stoppedBy)}"`}: ${says(error)}`,
      { cause: stoppedBy === undefined ? error : new AggregateError([stoppedBy, error]) },
    );
  }
}

/** The buyer's address as an Order keeps it. One that lacks a part is refused, and the refusal names the part. */
function destinationOf(address: AddressSnapshot) {
  try {
    return normalizeAddressSnapshot(address, "Shipping destination");
  } catch (error) {
    throw new OrderingDomainError((error as Error).message);
  }
}

/** A listing whose seller's address lacks a part can't be shipped, so another listing has to serve its line. */
function hasShippingOrigin(candidate: MarketplaceSupplyCandidate) {
  try {
    normalizeAddressSnapshot(candidate.shipFromAddress, "Shipping origin");
    return true;
  } catch {
    return false;
  }
}

async function applyTaxToPlan(
  plan: CheckoutPlan,
  buyerAccountId: AccountId,
  shippingAddress: CheckoutShippingAddressSnapshot,
  taxQuoteResolver: TaxQuoteResolver,
): Promise<CheckoutPlan> {
  const orderDrafts: SellerOrderDraft[] = [];
  let totalAmount = 0n;

  for (const draft of plan.orderDrafts) {
    const taxQuote = await taxQuoteResolver.quoteTax({
      buyerAccountId,
      sellerAccountId: draft.sellerAccountId,
      currencyCode: "usd",
      destinationAddress: shippingAddress,
      itemSubtotalAmount: draft.itemSubtotalAmount,
      shippingAmount: draft.shippingChargeAmount,
    });
    const salesTaxAmount = normalizeMoneyAmount(taxQuote.taxAmount, {
      fieldName: "Sales tax amount",
      allowZero: true,
    });
    const orderTotal = sumMoneyAmounts([draft.itemSubtotalAmount, draft.shippingChargeAmount, salesTaxAmount]);
    totalAmount += moneyToCents(orderTotal);
    orderDrafts.push({
      ...draft,
      salesTaxAmount,
      totalAmount: orderTotal,
      taxQuote,
    });
  }

  return {
    ...plan,
    totalAmount,
    orderDrafts,
  };
}

function chooseBestPlan(
  demandOptions: readonly (readonly DemandPlan[] | OpenDemand)[],
  shippingOption: ShippingOption,
  shippingQuotePolicy: ShippingQuotePolicy,
  postagePolicy: PostagePolicy,
  shippingRates: ShippingRates,
  priceOverrideAmount?: string,
  feeOverride?: Readonly<{
    marketplaceSalesFeePercentageBps: number;
    marketplaceSalesFeeFixedAmount: string;
    marketplaceSalesFeeCapAmount: string | null;
    marketplaceSalesFeeUnitAmount: string;
    sellerNetUnitAmount: string;
    termsScheduleId: string | null;
    termsAgreementId: string | null;
    termsResolvedAt: string;
    shippingAllowancePercentageBps?: number;
  }>,
  sourceType: OrderSourceType = "cart-checkout",
  sourceReferenceId: string | null = null,
  optimizationGoal: "lowest-total" | "fewest-shipments" = "lowest-total",
  checkoutReservations: readonly CheckoutInventoryReservationInput[] = [],
) {
  const bestPlan = bestDemandPlans(
    demandOptions,
    (chosen) =>
      quotePlan(
        chosen,
        shippingOption,
        shippingQuotePolicy,
        postagePolicy,
        shippingRates,
        priceOverrideAmount,
        feeOverride,
        sourceType,
        sourceReferenceId,
        checkoutReservations,
      ),
    (plan, than) =>
      optimizationGoal === "fewest-shipments"
        ? plan.orderCount < than.orderCount ||
          (plan.orderCount === than.orderCount && plan.totalAmount < than.totalAmount)
        : plan.totalAmount < than.totalAmount ||
          (plan.totalAmount === than.totalAmount && plan.itemSubtotalAmount < than.itemSubtotalAmount) ||
          (plan.totalAmount === than.totalAmount &&
            plan.itemSubtotalAmount === than.itemSubtotalAmount &&
            plan.orderCount < than.orderCount),
  );
  if (!bestPlan) {
    throw new OrderingDomainError("No valid checkout plan could be created.");
  }
  return bestPlan;
}

function planTermsForLines(
  lines: SellerOrderDraft["lines"],
  fieldName: "termsScheduleId" | "termsAgreementId" | "termsResolvedAt",
) {
  const values = [...new Set(lines.map((line) => line[fieldName]))];
  return values.length === 1 ? values[0] : null;
}

async function buildDemandOptions(
  db: PgQueryable,
  buyerAccountId: string | null,
  demandGroups: readonly MarketplaceDemand[],
  sellerAccountId?: string,
  sourceType: OrderSourceType = "cart-checkout",
  sourceReferenceId = "",
  ownHoldIds: readonly string[] = [],
  locked: readonly DemandAllocation[] = [],
) {
  const options: OpenDemand[] = [];

  for (const demand of demandGroups) {
    const rawCandidates = (await listOrderingSupplyCandidates(db, { ...demand, sellerAccountId }, ownHoldIds)).filter(
      hasShippingOrigin,
    );
    const candidates = buyerAccountId
      ? await applyPurchaseLimitAvailability(db, buyerAccountId, rawCandidates, sourceType, sourceReferenceId)
      : rawCandidates;
    options.push(
      openDemand(
        demand,
        candidates,
        locked.filter(({ candidate }) => candidate.productId === demand.productId.trim()),
      ),
    );
  }

  return options;
}

async function buildCheckoutDemandOptions(
  db: PgQueryable,
  buyerAccountId: string,
  lines: readonly CheckoutOrderLineSnapshot[],
  sourceType: OrderSourceType,
  sourceReferenceId: string,
  ownHoldIds: readonly string[],
  checked: ReadonlyMap<CheckoutOrderLineSnapshot, DemandAllocation> = new Map(),
) {
  const optimizedLines = lines.filter((line) => !isLockedCheckoutLine(line));
  const options: (readonly DemandPlan[] | OpenDemand)[] = [];
  const locked: DemandAllocation[] = [];

  for (const line of lines.filter(isLockedCheckoutLine)) {
    const lockedListingId = (line.lockedListingId ?? line.listingId ?? "").trim();
    if (!lockedListingId) {
      throw new OrderingDomainError("Locked checkout line must reference a listing.");
    }
    const candidate =
      checked.get(line)?.candidate ??
      (await getOrderingSupplyCandidateByListingId(db, lockedListingId, { ownHoldIds }));
    if (!candidate || !hasShippingOrigin(candidate)) {
      throw new OrderingDomainError(`Locked listing is not available for ${line.itemTitle}.`);
    }
    if (candidate.productId !== line.productId.trim()) {
      throw new OrderingDomainError("Locked listing does not match the selected product.");
    }
    const limitedCandidates = await applyPurchaseLimitAvailability(
      db,
      buyerAccountId,
      [candidate],
      sourceType,
      sourceReferenceId,
    );
    const limitedCandidate = limitedCandidates[0] ?? candidate;
    assertSupplyAvailable(
      [limitedCandidate],
      line.quantity,
      `Not enough active supply is available for ${candidate.itemTitle}.`,
    );
    locked.push({ candidate, quantity: line.quantity });
    options.push([
      {
        demand: {
          catalogItemId: limitedCandidate.catalogItemId,
          productId: limitedCandidate.productId,
          itemTitle: limitedCandidate.itemTitle,
          itemSubtitle: limitedCandidate.itemSubtitle,
          selectedOptions: limitedCandidate.selectedOptions,
          productSummary: limitedCandidate.productSummary,
          quantity: line.quantity,
        },
        allocations: [{ candidate: limitedCandidate, quantity: line.quantity }],
      },
    ]);
  }

  const optimizedProducts = new Set(optimizedLines.map((line) => line.productId.trim()));
  for (const { candidate } of locked) {
    // An optimized line of the same product is planned beside its locked lines below.
    if (optimizedProducts.has(candidate.productId)) continue;
    if (!fitsStock(locked.filter((other) => other.candidate.productId === candidate.productId))) {
      throw new OrderingDomainError(`Not enough active supply is available for ${candidate.itemTitle}.`);
    }
  }

  if (optimizedLines.length > 0) {
    options.push(
      ...(await buildDemandOptions(
        db,
        buyerAccountId,
        groupDemands(optimizedLines),
        undefined,
        sourceType,
        sourceReferenceId,
        ownHoldIds,
        locked,
      )),
    );
  }

  return options;
}

/**
 * What a buyer agreed to, which a confirm compares with what it would order. The estimate's dates and packages
 * count, not the sentence on how they came about: that changes at the seller's midnight though the dates stay.
 */
function previewRevision(preview: Omit<CheckoutFulfillmentPreview, "revision">) {
  return [
    preview.optimizationGoal,
    preview.readyLineKeys.join(","),
    preview.unavailableLineKeys.join(","),
    preview.sellerGroups
      .map((group) =>
        [
          group.sellerAccountId,
          group.sellerDisplayName ?? "",
          group.totalAmount,
          group.postageRequirements.policyVersion,
          group.postageRequirements.parcelRequired ? "parcel" : "letter-eligible",
          group.postageRequirements.parcelReasons.join("+"),
          group.postageRequirements.signatureRequired ? "signature" : "no-signature",
          group.postageRequirements.signatureReasons.join("+"),
          group.postageRequirements.insuranceRequired ? "insurance" : "no-insurance",
          group.postageRequirements.insuranceReasons.join("+"),
          group.postageRequirements.insuredValueAmount ?? "",
          group.postageRequirements.shippingEvidenceTier,
          group.deliveryEstimate.earliestDate,
          group.deliveryEstimate.latestDate,
          group.deliveryEstimate.packageCount,
          group.lines
            .map((line) =>
              [
                line.lineKey,
                line.listingId,
                line.quantity,
                line.estimatedUnitPriceAmount,
                line.priceState,
                line.materialChangeReasons.join("+"),
              ].join(":"),
            )
            .join("|"),
        ].join("="),
      )
      .join(";"),
    preview.totals.totalAmount,
    preview.authenticityCheckOffer?.quote_fingerprint ?? "no-authenticity-check-offer",
  ].join("#");
}

function fulfillmentDeliveryPromiseForDraft(
  draft: SellerOrderDraft,
  shippingDestinationSnapshot: CheckoutShippingAddressSnapshot | null | undefined,
  authenticityCheckSelected?: boolean,
) {
  const postagePolicySnapshot = requirePostagePolicySnapshot(draft);
  const serviceLevels = [
    ...draft.shippingPlanSnapshot.packages.map((pkg) => pkg.serviceLevel),
    ...(postagePolicySnapshot.signatureRequired ? ["signature-required"] : []),
    ...(postagePolicySnapshot.insuranceRequired ? ["insurance-required"] : []),
    postagePolicySnapshot.shippingEvidenceTier,
  ];

  return createFulfillmentDeliveryPromise({
    shippingOption: draft.shippingOption,
    packageCount: draft.shippingPlanSnapshot.packageCount,
    serviceLevels,
    shipFrom: draft.shippingOriginSnapshot,
    shipTo: shippingDestinationSnapshot,
    authenticityCheckSelected,
  });
}

/** The most lines one checkout can ask for, as many as one change to a cart can add. */
const MAX_CHECKOUT_LINES = 250;

/** Refuses more lines than a checkout has, and units that cannot be sold, before anything is read or stored for them. */
function assertCheckoutLines(lines: readonly CheckoutOrderLineSnapshot[]) {
  if (lines.length > MAX_CHECKOUT_LINES) {
    throw new OrderingDomainError(`A checkout is limited to ${MAX_CHECKOUT_LINES} products.`);
  }
  for (const line of lines) {
    ensurePositiveInteger(line.quantity, "Checkout quantity must be a positive whole number.");
  }
}

/**
 * Resolves the authenticity-check opt-in offer (m109) for a checkout
 * plan: single-seller only in v1 (mirrors the issue's own "all lines are
 * eligible (single seller -- already the order shape)" simplification),
 * banded on the declared item subtotal of that one seller order. Returns
 * null when the plan spans more than one seller or the policy resolver
 * host port is not wired (feature effectively off), rather than an
 * ineligible quote, so callers can distinguish "not offered" from
 * "offered but below threshold."
 */
async function resolveAuthenticityCheckOffer(
  deps: Pick<OrderRuntimeDeps, "authenticityFeePolicyResolver">,
  plan: Pick<CheckoutPlan, "orderDrafts">,
): Promise<AuthenticityCheckFeeQuote | null> {
  if (!deps.authenticityFeePolicyResolver || plan.orderDrafts.length !== 1) {
    return null;
  }

  const draft = plan.orderDrafts[0]!;
  const resolved = await deps.authenticityFeePolicyResolver.resolveAuthenticityFeePolicy();
  return quoteAuthenticityCheckFee({ orderValueAmount: draft.itemSubtotalAmount }, resolved.value);
}

/**
 * Validates and freezes the buyer's authenticity-check opt-in at order
 * creation. Re-resolves the policy and recomputes the fee live against the
 * committed order value rather than trusting the client-supplied amount --
 * the buyer only supplies the fingerprint of the quote they saw at opt-in
 * time, which must match Ordering's authoritative recomputation exactly
 * (order value and policy version) or the whole checkout
 * submission is rejected as stale (`authenticity_fee_quote_stale`),
 * mirroring the marketplace checkout fee's `fee_quote_stale` 409 pattern.
 */
async function resolveAuthenticityCheckOptIn(
  deps: Pick<OrderRuntimeDeps, "authenticityFeePolicyResolver">,
  plan: Pick<CheckoutPlan, "orderDrafts">,
  optIn: Readonly<{ selected: true; quoteFingerprint: string }> | null | undefined,
): Promise<AuthenticityCheckFeeQuote | null> {
  if (!optIn?.selected) {
    return null;
  }

  const offer = await resolveAuthenticityCheckOffer(deps, plan);
  if (!offer || !offer.eligible) {
    throw new OrderingDomainError("Authenticity check is no longer available for this order.");
  }
  if (offer.quote_fingerprint !== optIn.quoteFingerprint) {
    throw new OrderingDomainError(`authenticity_fee_quote_stale:${JSON.stringify(offer)}`);
  }

  return offer;
}

function requirePostagePolicySnapshot(draft: SellerOrderDraft) {
  const snapshot = draft.shippingPlanSnapshot.postagePolicySnapshot;
  if (!snapshot) {
    throw new OrderingDomainError("Shipping plan is missing a postage policy snapshot.");
  }
  return snapshot;
}

function postageRequirementsForDraft(draft: SellerOrderDraft) {
  const snapshot = requirePostagePolicySnapshot(draft);
  return {
    policyVersion: snapshot.policyVersion,
    parcelRequired: snapshot.parcelRequired,
    parcelReasons: snapshot.parcelReasons,
    signatureRequired: snapshot.signatureRequired,
    signatureReasons: snapshot.signatureReasons,
    insuranceRequired: snapshot.insuranceRequired,
    insuranceReasons: snapshot.insuranceReasons,
    insuredValueAmount: snapshot.insuredValueAmount,
    shippingEvidenceTier: snapshot.shippingEvidenceTier,
  };
}

function planToPreview(
  params: Readonly<{
    plan: CheckoutPlan;
    sourceLines: readonly CheckoutOrderLineSnapshot[];
    optimizationGoal: "lowest-total" | "fewest-shipments";
    shippingDestinationSnapshot?: CheckoutShippingAddressSnapshot | null;
    unavailableLines: CheckoutFulfillmentPreview["unavailableLines"];
    authenticityCheckOptIn?: boolean;
    authenticityCheckOffer?: AuthenticityCheckFeeQuote | null;
  }>,
): CheckoutFulfillmentPreview {
  const lineKeysByDemand = new Map<string, string[]>();
  params.sourceLines.forEach((line, index) => {
    const key = buildDemandSignature(line.productId);
    lineKeysByDemand.set(key, [...(lineKeysByDemand.get(key) ?? []), checkoutLineKey(line, index)]);
  });

  const readyLineKeys = params.sourceLines
    .map(checkoutLineKey)
    .filter((key) => !params.unavailableLines.some((line) => line.lineKey === key));
  const sellerGroups = params.plan.orderDrafts.map((draft) => ({
    sellerAccountId: draft.sellerAccountId,
    sellerDisplayName: draft.sellerDisplayName,
    itemSubtotalAmount: draft.itemSubtotalAmount,
    shippingChargeAmount: draft.shippingChargeAmount,
    salesTaxAmount: draft.salesTaxAmount,
    totalAmount: draft.totalAmount,
    postageRequirements: postageRequirementsForDraft(draft),
    deliveryEstimate: fulfillmentDeliveryPromiseForDraft(
      draft,
      params.shippingDestinationSnapshot,
      params.authenticityCheckOptIn,
    ),
    lines: draft.lines.map((line) => {
      const demandKey = buildDemandSignature(line.productId);
      const lineKey = lineKeysByDemand.get(demandKey)?.shift() ?? line.listingId;
      const sourceLine = params.sourceLines.find((source, index) => checkoutLineKey(source, index) === lineKey);
      const locked = sourceLine ? isLockedCheckoutLine(sourceLine) : false;
      return {
        lineKey,
        listingId: line.listingId,
        sellerAccountId: draft.sellerAccountId,
        inventoryItemId: line.inventoryItemId,
        catalogItemId: line.catalogItemId,
        productId: line.productId,
        itemTitle: line.itemTitle,
        productSummary: line.productSummary,
        quantity: line.quantity,
        estimatedUnitPriceAmount: line.unitPriceAmount,
        estimatedLineTotalAmount: line.lineTotalAmount,
        priceState: locked ? ("locked" as const) : ("available" as const),
        materialChangeReasons: [] as string[],
      };
    }),
  }));
  const shippingAmount = sumMoneyAmounts(params.plan.orderDrafts.map((draft) => draft.shippingChargeAmount));
  const salesTaxAmount = sumMoneyAmounts(params.plan.orderDrafts.map((draft) => draft.salesTaxAmount));
  const materialChangeReasons = sellerGroups.flatMap((group) =>
    group.lines.flatMap((line) => line.materialChangeReasons),
  );
  // The payable total reflects the authenticity check fee only once the
  // buyer has actually opted in (not merely because the order is
  // eligible) -- otherwise the preview would overstate the total for
  // buyers who never selected it.
  const authenticityCheckFeeAmount =
    params.authenticityCheckOptIn && params.authenticityCheckOffer?.eligible
      ? params.authenticityCheckOffer.fee_amount
      : "0.00";
  const withoutRevision = {
    optimizationGoal: params.optimizationGoal,
    readyLineKeys,
    unavailableLineKeys: params.unavailableLines.map((line) => line.lineKey),
    sellerGroups,
    totals: {
      itemSubtotalAmount: centsToMoneyAmount(params.plan.itemSubtotalAmount),
      shippingAmount,
      salesTaxAmount,
      totalAmount: addMoneyAmounts(centsToMoneyAmount(params.plan.totalAmount), authenticityCheckFeeAmount),
      packageCount: params.plan.orderCount,
    },
    unavailableLines: params.unavailableLines,
    materialChangeReasons,
    authenticityCheckOffer: params.authenticityCheckOffer ?? null,
  };

  return {
    ...withoutRevision,
    revision: previewRevision(withoutRevision),
  };
}

async function getPurchaseWithDeliverySummary(
  db: PgQueryable,
  orderId: string,
  buyerAccountId: string,
  photoDelivery: ListingPhotoDelivery | undefined,
): Promise<
  | (NonNullable<Awaited<ReturnType<typeof getPurchase>>> &
      Readonly<{ delivery_summary?: Awaited<ReturnType<typeof getOrderingOrderDeliverySummary>> }>)
  | null
> {
  const purchase = await getPurchase(db, orderId, buyerAccountId, photoDelivery);
  if (!purchase) {
    return null;
  }
  return { ...purchase, delivery_summary: await getOrderingOrderDeliverySummary(db, orderId) };
}

const paymentDeadlineDeferralReasons = [
  "payment-unverified",
  "processor-unreachable",
  "payment-open",
  /** Paid: the processor confirms it and Payments could not record it. */
  "capture-not-recorded",
  /** Paid: Payments recorded it and Ordering has not received it. */
  "capture-not-received",
  /** Paid: Ordering received it and has not applied it to the order. */
  "capture-not-applied",
  "cancel-failed",
] as const;
type PaymentDeadlineDeferralReason = (typeof paymentDeadlineDeferralReasons)[number];

/** A pass starts no further order after this long, so other scheduled work gets its turn. */
const PAYMENT_DEADLINE_PASS_BUDGET_MS = 30_000;
/** How long a payment the processor is still handling is left alone before Ordering asks about it again. */
const OPEN_PAYMENT_RECHECK_MS = 15 * 60 * 1000;

type PaymentDeadlineSweepResult = Readonly<{
  checked: number;
  /** Orders of this page left for the next pass, because this one used up its time. */
  notReached: number;
  cancelled: number;
  progressed: number;
  deferred: number;
  deferredByReason: Readonly<Record<PaymentDeadlineDeferralReason, number>>;
  /** Every checked order this pass kept. Operators find the ones that stay kept in Operations Attention. */
  deferredOrders: readonly Readonly<{ orderId: string; reason: PaymentDeadlineDeferralReason }>[];
  failed: number;
}>;

export function createOrderingOrderRuntime(deps: OrderRuntimeDeps): OrderingOrderServices {
  let paymentDeadlineCursor: Awaited<ReturnType<typeof listPendingPaymentOrdersPastDeadline>>["nextCursor"] = null;
  const openPayments = new Map<string, Readonly<{ paymentKey: string; recheckAt: number }>>();
  const taxQuoteResolver = deps.taxQuoteResolver ?? zeroTaxQuoteResolver;
  const postagePolicyResolver = deps.postagePolicyResolver ?? defaultPostagePolicyResolver;
  const notificationOutbox = deps.notificationOutbox ?? createNoopNotificationOutbox();
  const orderAggregate = (eventStore: EventStore) =>
    createAggregateCommandHandler({
      eventStore,
      codec: createPassthroughDomainEventCodec<OrderingOrderEvent>(),
      initialState: () => initialOrderingOrderState,
      evolve: evolveOrderingOrder,
      decide: decideOrderingOrder,
    });
  const { commandHandler, repository } = orderAggregate(deps.eventStore);
  const eventStoreInTransaction = (client: PgQueryable): EventStore => {
    const append = deps.eventStore.appendToStreamInTransaction;
    const read = deps.eventStore.readStreamInTransaction;
    if (!append || !read) throw new OrderingDomainError("Ordering requires a transaction-bound event store.");
    return {
      ...deps.eventStore,
      readStream: (input) => read(client, input),
      appendToStream: (input) => append(client, input),
    };
  };
  const orderHandlerInTransaction = (client: PgQueryable) =>
    orderAggregate(eventStoreInTransaction(client)).commandHandler;
  /** Cancels an order and gives the buyer's purchase limit back, both or neither. */
  const cancelOrderAndReleaseLimits = (
    orderId: string,
    order: Parameters<typeof releasePurchaseLimitClaimsForOrder>[1] | null,
    cancellation: Readonly<{ cancelledAt: string; reason: string; packingStartedAt?: string }>,
    context: EventStoreContext,
  ) =>
    withPgTransaction(deps.db, async (client) => {
      // The append comes last: its event store lock is held until the commit.
      if (order) await releasePurchaseLimitClaimsForOrder(client, order);
      return orderHandlerInTransaction(client)({
        streamId: `ordering.order-${orderId}`,
        command: { type: "CancelOrder", ...cancellation },
        context,
      });
    });
  const sellerCapacityAggregate = (eventStore: EventStore) =>
    createAggregateCommandHandler({
      eventStore,
      codec: createPassthroughDomainEventCodec<SellerCapacitySignalEvent>(),
      initialState: () => initialSellerCapacitySignalState,
      evolve: evolveSellerCapacitySignal,
      decide: decideSellerCapacitySignal,
    });

  /**
   * Order Capacity enforcement (m127): recomputes the seller's
   * current at-capacity truth under their capacity-row lock, then reports
   * it to the idempotent signal decider. Every claim, release, and
   * capacity-setting change funnels through this one function, so "exactly
   * one event per crossing" falls out of decider idempotency rather than
   * needing each call site to detect the crossing itself.
   */
  const reconcileAndSignalSellerCapacity = async (
    sellerAccountId: string,
    context: EventStoreContext,
    transactionClient?: PgQueryable,
  ) => {
    await reconcileSellerOrderCapacity(
      deps.db,
      sellerAccountId,
      async ({ atCapacity }, client) => {
        const handler = sellerCapacityAggregate(eventStoreInTransaction(client)).commandHandler;
        await handler({
          streamId: `ordering.seller-capacity-${sellerAccountId}`,
          command: atCapacity
            ? { type: "MarkSellerAtCapacity", accountId: sellerAccountId }
            : { type: "ClearSellerAtCapacity", accountId: sellerAccountId },
          context,
        });
      },
      transactionClient,
    );
  };

  /**
   * The cleanup-authority capability is resolved once, at construction. A
   * host that supplies `not-mounted` produces no observation function, so
   * there is nothing for a route to mount and no placeholder to call.
   */
  const inventoryCleanupAuthorityCapability = deps.inventoryCleanupAuthority;
  const cleanupAuthority: OrderingCleanupAuthorityServices =
    inventoryCleanupAuthorityCapability.kind === "available"
      ? {
          kind: "available",
          observeBuyerOrderCleanupAuthority: (input) =>
            observeBuyerOrderCleanupAuthority(
              { eventStore: deps.eventStore, inventory: inventoryCleanupAuthorityCapability.port },
              input,
            ),
        }
      : { kind: "not-mounted" };

  const claimedOrderStreamStatus = async (claim: OrderSourceClaim, client?: PgQueryable) => {
    const sourceRepository = client ? orderAggregate(eventStoreInTransaction(client)).repository : repository;
    const loadedOrders = await Promise.all(
      claim.orderIds.map((orderId) => sourceRepository.load(`ordering.order-${orderId}`)),
    );
    const existingCount = loadedOrders.filter(({ state }) => state.orderId !== null).length;
    const matchingCount = loadedOrders.filter(
      ({ state }) =>
        state.orderId !== null &&
        state.sourceType === claim.sourceType &&
        state.sourceReferenceId === claim.sourceReferenceId &&
        state.buyerAccountId === claim.buyerAccountId,
    ).length;
    return { existingCount, matchingCount };
  };

  /** The claim of orders that exist; null while there are none. */
  const claimWithOrders = async (claim: OrderSourceClaim): Promise<OrderSourceClaim | null> => {
    if (claim.status !== "pending") return claim.status === "created" ? claim : null;
    const { existingCount, matchingCount } = await claimedOrderStreamStatus(claim);
    // The attempt that made the orders can have committed since the claim was read. What it stored then counts.
    const stored = await getOrderSourceClaim(deps.db, claim.sourceType, claim.sourceReferenceId);
    if (stored?.status === "created" && stored.buyerAccountId === claim.buyerAccountId) return stored;
    return existingCount === claim.orderIds.length && matchingCount === claim.orderIds.length ? claim : null;
  };

  const ordersOf = ({ orderIds, orderedLines }: OrderSourceClaim): CheckoutOrders => ({
    orderIds: [...orderIds],
    ...(orderedLines && { orderedLines }),
  });

  const completedOrderSourceResult = async (claim: OrderSourceClaim) => {
    const found = await claimWithOrders(claim);
    if (!found) return null;
    const completed =
      found.status === "pending" ? await completeOrderSourceClaim(deps.db, found, found.orderIds, null) : found;
    return { ...ordersOf(completed), rejectedSellerAccountIds: [] };
  };

  const createOrdersFromPlan = async (
    buyerAccountId: AccountId,
    plan: CheckoutPlan,
    shippingDestinationSnapshot: AddressSnapshot,
    context: EventStoreContext,
    orderIdsOverride?: readonly OrderId[],
    authenticityPlan?: AuthenticityCheckFeeQuote | null,
    checkout?: Readonly<{ claim: OrderSourceClaim; lines: readonly AskedCheckoutLine[] }>,
  ) => {
    const sourceClaim = checkout?.claim;
    if (orderIdsOverride && orderIdsOverride.length !== plan.orderDrafts.length) {
      throw new OrderingDomainError("Order seed overrides must match the number of generated seller orders.");
    }
    if (authenticityPlan && plan.orderDrafts.length !== 1) {
      throw new OrderingDomainError("Authenticity check requires a single-seller order.");
    }

    // An amount that refuses the Orders does so before anything is claimed for them.
    const sellerPayoutAmounts = plan.orderDrafts.map(sellerPayoutOf);
    const cardVariants = await getCardVariants(
      deps.db,
      plan.orderDrafts.flatMap((draft) => draft.lines.map((line) => line.catalogItemId)),
    );

    // Order Capacity enforcement (m127): order ids are generated up
    // front (instead of inline per draft below) so the plan-stage claim can
    // insert one row per Open Order -- keyed by the same id CreateOrder
    // will use -- before any CreateOrder command is dispatched. Claiming is
    // grouped per seller so a multi-origin same-seller plan claims (or
    // rejects) all of that seller's drafts atomically together.
    const generatedOrderIds = plan.orderDrafts.map(
      (_, index) => orderIdsOverride?.[index] ?? (createId("ord") as OrderId),
    );
    const capacityGroups = new Map<string, string[]>();
    plan.orderDrafts.forEach((draft, index) => {
      const group = capacityGroups.get(draft.sellerAccountId) ?? [];
      group.push(generatedOrderIds[index]!);
      capacityGroups.set(draft.sellerAccountId, group);
    });
    const acceptedOffers = plan.orderDrafts.every((draft) => draft.sourceType === "offer-acceptance");
    // The units are claimed for every seller at once, before the places among their open orders: a Listing that has
    // too few left refuses the whole checkout, and an accepted Offer keeps the units it was admitted with.
    const plannedOrders = plan.orderDrafts.map((draft, index) => ({
      orderId: generatedOrderIds[index]!,
      sourceReferenceId: draft.sourceReferenceId ?? null,
      sellerAccountId: draft.sellerAccountId,
      lines: draft.lines,
    }));
    if (acceptedOffers) await moveOfferListingQuantitiesToOrders(deps.db, plannedOrders, plan.offerIds ?? []);
    else
      await claimCheckoutListingQuantities(
        deps.db,
        plannedOrders,
        sourceClaim && ((client) => lockPendingOrderSourceClaim(client, sourceClaim)),
      );
    const capacityClaimResult = await claimSellerOrderCapacity(
      deps.db,
      [...capacityGroups.entries()].map(
        ([sellerAccountId, orderIdsForSeller]): SellerOrderCapacityGroup => ({
          sellerAccountId,
          orderIds: orderIdsForSeller,
          mayExceedCap: acceptedOffers,
          offerSourceIds: acceptedOffers ? plan.orderDrafts.flatMap((draft) => draft.sourceReferenceId ?? []) : [],
        }),
      ),
      (sellerAccountId) => reconcileAndSignalSellerCapacity(sellerAccountId, context),
      sourceClaim &&
        (async (client) => {
          await lockPendingOrderSourceClaim(client, sourceClaim);
          await renewOrderSourceClaim(client, sourceClaim);
        }),
    );
    const rejectedSellerAccountIds = capacityClaimResult.rejectedSellerAccountIds;
    const leftOutOrderIds = generatedOrderIds.filter((_, index) =>
      rejectedSellerAccountIds.includes(plan.orderDrafts[index]!.sellerAccountId),
    );

    const orderIds: OrderId[] = [];
    const createCommands: Parameters<typeof commandHandler>[0][] = [];

    for (const [draftIndex, draft] of plan.orderDrafts.entries()) {
      if (rejectedSellerAccountIds.includes(draft.sellerAccountId)) {
        continue;
      }
      const marketplaceSalesFeeAmount = sumMoneyAmounts(draft.lines.map((line) => line.marketplaceSalesFeeTotalAmount));
      const sellerNetAmount = sumMoneyAmounts(draft.lines.map((line) => line.sellerNetTotalAmount));
      const sellerPayoutAmount = sellerPayoutAmounts[draftIndex]!;
      const shippingAllowancePercentageBps = planShippingAllowanceBps(draft.lines);
      const firstLine = draft.lines[0];
      const termsScheduleId = firstLine ? planTermsForLines(draft.lines, "termsScheduleId") : null;
      const termsAgreementId = firstLine ? planTermsForLines(draft.lines, "termsAgreementId") : null;
      const termsResolvedAt = firstLine
        ? (planTermsForLines(draft.lines, "termsResolvedAt") ?? new Date().toISOString())
        : new Date().toISOString();
      const orderId = generatedOrderIds[draftIndex]!;
      // The authenticity fee is a buyer-charged addition to the order total
      // (like tax), applied to the sole seller order draft when the buyer
      // opted in -- v1 is single-seller only (asserted above).
      const authenticityFeeAmount = draftIndex === 0 ? (authenticityPlan?.fee_amount ?? null) : null;
      const totalAmount = authenticityFeeAmount
        ? addMoneyAmounts(draft.totalAmount, authenticityFeeAmount)
        : draft.totalAmount;
      createCommands.push({
        streamId: `ordering.order-${orderId}`,
        command: {
          type: "CreateOrder",
          orderId,
          sourceType: draft.sourceType,
          sourceReferenceId: draft.sourceReferenceId,
          buyerAccountId,
          sellerAccountId: draft.sellerAccountId as AccountId,
          shippingOption: draft.shippingOption,
          itemSubtotalAmount: draft.itemSubtotalAmount,
          shippingBaseAmount: draft.shippingBaseAmount,
          shippingDiscountAmount: draft.shippingDiscountAmount,
          shippingAllowanceAmount: draft.shippingAllowanceAmount,
          shippingOverageAmount: draft.shippingOverageAmount,
          protectionAmount: draft.protectionAmount,
          protectionAllowanceAmount: draft.protectionAllowanceAmount,
          protectionOverageAmount: draft.protectionOverageAmount,
          shippingChargeAmount: draft.shippingChargeAmount,
          shippingPlanSnapshot: draft.shippingPlanSnapshot,
          salesTaxAmount: draft.salesTaxAmount,
          totalAmount,
          authenticityPlanSnapshot:
            authenticityFeeAmount && authenticityPlan
              ? {
                  feeAmount: authenticityFeeAmount,
                  payer: "buyer",
                  policyVersion: authenticityPlan.policy_version,
                  thresholdAmount: authenticityPlan.threshold_amount,
                  orderValueAmount: authenticityPlan.order_value_amount,
                  quotedAt: authenticityPlan.quoted_at,
                }
              : null,
          taxSnapshot: {
            taxableAmount: draft.taxQuote.taxableAmount,
            salesTaxAmount: draft.salesTaxAmount,
            jurisdictionCountry: draft.taxQuote.jurisdictionCountry,
            jurisdictionState: draft.taxQuote.jurisdictionState,
            rateBps: draft.taxQuote.rateBps,
            providerName: draft.taxQuote.providerName,
            providerQuoteReference: draft.taxQuote.providerQuoteReference,
            quotedAt: draft.taxQuote.quotedAt,
          },
          commercialTermsSnapshot: {
            marketplaceSalesFeeAmount,
            marketplaceSalesFeeLines: draft.lines.map((line) => ({
              lineId: line.lineId,
              unitPriceAmount: line.unitPriceAmount,
              quantity: line.quantity,
              marketplaceSalesFeePercentageBps: line.marketplaceSalesFeePercentageBps,
              marketplaceSalesFeeFixedAmount: line.marketplaceSalesFeeFixedAmount,
              marketplaceSalesFeeCapAmount: line.marketplaceSalesFeeCapAmount,
              marketplaceSalesFeeUnitAmount: line.marketplaceSalesFeeUnitAmount,
              marketplaceSalesFeeTotalAmount: line.marketplaceSalesFeeTotalAmount,
            })),
            sellerNetAmount,
            sellerItemNetAmount: sellerNetAmount,
            shippingAllowanceAmount: draft.shippingAllowanceAmount,
            sellerShippingPayoutAmount: draft.sellerShippingPayoutAmount,
            protectionAmount: draft.protectionAmount,
            protectionAllowanceAmount: draft.protectionAllowanceAmount,
            protectionOverageAmount: draft.protectionOverageAmount,
            sellerPayoutAmount,
            shippingAllowancePercentageBps,
            shippingRates: draft.shippingRates,
            termsScheduleId,
            termsAgreementId,
            termsResolvedAt,
          },
          shippingDestinationSnapshot,
          shippingOriginSnapshot: draft.shippingOriginSnapshot,
          lines: draft.lines.map((line) => {
            const cardVariant = cardVariants.get(line.catalogItemId);
            return cardVariant ? { ...line, cardVariant } : line;
          }),
          reservationRequests: draft.reservations.map((reservation) => ({
            reservationRequestId: reservation.reservationRequestId,
            inventoryItemId: reservation.inventoryItemId,
            sellerAccountId: draft.sellerAccountId,
            quantity: reservation.quantity,
            holdId: reservation.holdId,
          })),
        },
        context,
      });
      orderIds.push(orderId);
    }

    const createAll = async (create: typeof commandHandler) => {
      const events: StoredEvent[] = [];
      for (const command of createCommands) events.push(...(await create(command)).storedEvents);
      return events;
    };
    const orderedLines =
      checkout &&
      orderedCheckoutLines(
        checkout.lines,
        plan.orderDrafts
          .filter((draft) => !rejectedSellerAccountIds.includes(draft.sellerAccountId))
          .flatMap((draft) => draft.lines),
      );
    let storedEvents: readonly StoredEvent[] = [];
    if (!sourceClaim) {
      storedEvents = await createAll(commandHandler);
    } else if (orderIds.length > 0) {
      // Every Order of the checkout and its completed claim commit together, so
      // a stop or a later failure can never leave the buyer with some of them.
      storedEvents = await withPgTransaction(deps.db, async (client) => {
        await lockPendingOrderSourceClaim(client, sourceClaim);
        // A seller left out gets no Order, so the buyer's limits and the units for their listings are given back.
        const leftOut = plan.orderDrafts.filter((draft) => rejectedSellerAccountIds.includes(draft.sellerAccountId));
        await releasePurchaseLimitClaimsForOrder(client, {
          source_type: sourceClaim.sourceType,
          source_reference_id: sourceClaim.sourceReferenceId,
          buyer_account_id: buyerAccountId,
          lines: leftOut.flatMap((draft) => draft.lines.map((line) => ({ listing_id: line.listingId }))),
        });
        await releaseListingQuantityClaims(client, leftOutOrderIds);
        const events = await createAll(orderHandlerInTransaction(client));
        await completeOrderSourceClaim(client, sourceClaim, orderIds, orderedLines ?? null);
        return events;
      });
    }

    return {
      orderIds,
      ...(orderedLines && { orderedLines }),
      rejectedSellerAccountIds,
      ...orderingCommitMetadataFromStoredEvents(storedEvents),
    };
  };

  const buildAcceptedOfferPlan = async (
    params: Readonly<{
      offerId: string;
      buyerAccountId: AccountId;
      sellerAccountId: AccountId;
      listingId: string;
      inventoryItemId: string;
      listingVersion: number;
      catalogItemId: string;
      productId: string;
      itemTitle: string;
      itemSubtitle: string | null;
      selectedOptions: { dimensionId: string; optionId: string }[];
      productSummary: string | null;
      priceAmount: string;
      marketplaceSalesFeePercentageBps: number;
      marketplaceSalesFeeFixedAmount: string;
      marketplaceSalesFeeCapAmount: string | null;
      marketplaceSalesFeeUnitAmount: string;
      sellerNetUnitAmount: string;
      termsScheduleId: string | null;
      termsAgreementId: string | null;
      termsResolvedAt: string;
      feeQuoteFingerprint: string;
      listingEvidencePolicyId: string | null;
      listingEvidencePolicyVersion: number | null;
      listingEvidencePolicyHash: string;
      listingEvidenceSnapshot: MarketplaceOfferAcceptedPayload["listingEvidenceSnapshot"];
      shippingAllowancePercentageBps?: number;
      shippingDestinationSnapshot: AddressSnapshot;
      quantityRequested: number;
    }>,
    shippingRates: ShippingRates,
  ) => {
    const demandGroups: MarketplaceDemand[] = [
      {
        catalogItemId: params.catalogItemId as CatalogItemId,
        productId: params.productId as ProductKey,
        itemTitle: params.itemTitle,
        itemSubtitle: params.itemSubtitle,
        selectedOptions: params.selectedOptions,
        productSummary: params.productSummary,
        quantity: params.quantityRequested,
      },
    ];
    const candidate = await getOrderingSupplyCandidateByListingId(deps.db, params.listingId, {
      committedUnits: params.quantityRequested,
    });
    if (!candidate) {
      throw new OrderingDomainError(
        `Committed Listing ${params.listingId} ${await explainUnavailableCommittedListing(deps.db, params.listingId)}.`,
      );
    }
    if (
      candidate.sellerAccountId !== params.sellerAccountId ||
      candidate.inventoryItemId !== params.inventoryItemId ||
      candidate.catalogItemId !== params.catalogItemId ||
      candidate.productId !== params.productId
    ) {
      throw new OrderingDomainError("Committed Listing references do not match the Marketplace acceptance fact.");
    }
    const limitedCandidates = await applyPurchaseLimitAvailability(
      deps.db,
      params.buyerAccountId,
      [candidate],
      "offer-acceptance",
      params.offerId,
    );
    const committedCandidate = limitedCandidates[0] ?? candidate;
    assertSupplyAvailable(
      [committedCandidate],
      params.quantityRequested,
      `Committed Listing ${params.listingId} no longer has enough reservable supply.`,
    );
    const demandOptions: DemandPlan[][] = [
      [
        {
          demand: demandGroups[0]!,
          allocations: [{ candidate: committedCandidate, quantity: params.quantityRequested }],
        },
      ],
    ];
    const postagePolicy = await postagePolicyResolver();
    const acceptedOfferPriceAmount = normalizeMoneyAmount(params.priceAmount, {
      fieldName: "Accepted offer price",
    });
    const plan = chooseBestPlan(
      demandOptions,
      "standard",
      deps.shippingQuotePolicy,
      postagePolicy,
      shippingRates,
      acceptedOfferPriceAmount,
      {
        marketplaceSalesFeePercentageBps: params.marketplaceSalesFeePercentageBps,
        marketplaceSalesFeeFixedAmount: normalizeMoneyAmount(params.marketplaceSalesFeeFixedAmount, {
          fieldName: "Accepted offer marketplace sales fee fixed amount",
          allowZero: true,
        }),
        marketplaceSalesFeeCapAmount:
          params.marketplaceSalesFeeCapAmount === null
            ? null
            : normalizeMoneyAmount(params.marketplaceSalesFeeCapAmount, {
                fieldName: "Accepted offer marketplace sales fee cap amount",
              }),
        marketplaceSalesFeeUnitAmount: normalizeMoneyAmount(params.marketplaceSalesFeeUnitAmount, {
          fieldName: "Accepted offer marketplace sales fee",
          allowZero: true,
        }),
        sellerNetUnitAmount: normalizeMoneyAmount(params.sellerNetUnitAmount, {
          fieldName: "Accepted offer seller net",
          allowZero: true,
        }),
        termsScheduleId: params.termsScheduleId,
        termsAgreementId: params.termsAgreementId,
        termsResolvedAt: params.termsResolvedAt,
        shippingAllowancePercentageBps: params.shippingAllowancePercentageBps,
      },
      "offer-acceptance",
      params.offerId,
    );
    const taxAdjustedPlan = await applyTaxToPlan(
      plan,
      params.buyerAccountId,
      normalizeAddressSnapshot(params.shippingDestinationSnapshot, "Shipping destination"),
      taxQuoteResolver,
    );
    return {
      ...taxAdjustedPlan,
      unheldQuantity: candidate.itemStock.unheldQuantity,
      orderDrafts: taxAdjustedPlan.orderDrafts.map((draft) => ({
        ...draft,
        lines: draft.lines.map((line) => ({
          ...line,
          listingEvidenceSnapshot: params.listingEvidenceSnapshot ?? null,
        })),
      })),
    };
  };

  const createOrdersFromAcceptedOffer = async (
    params: Readonly<{
      offerId: string;
      buyerAccountId: AccountId;
      sellerAccountId: AccountId;
      listingId: string;
      inventoryItemId: string;
      listingVersion: number;
      catalogItemId: string;
      productId: string;
      itemTitle: string;
      itemSubtitle: string | null;
      selectedOptions: { dimensionId: string; optionId: string }[];
      productSummary: string | null;
      priceAmount: string;
      marketplaceSalesFeePercentageBps: number;
      marketplaceSalesFeeFixedAmount: string;
      marketplaceSalesFeeCapAmount: string | null;
      marketplaceSalesFeeUnitAmount: string;
      sellerNetUnitAmount: string;
      termsScheduleId: string | null;
      termsAgreementId: string | null;
      termsResolvedAt: string;
      feeQuoteFingerprint: string;
      listingEvidencePolicyId: string | null;
      listingEvidencePolicyVersion: number | null;
      listingEvidencePolicyHash: string;
      listingEvidenceSnapshot: MarketplaceOfferAcceptedPayload["listingEvidenceSnapshot"];
      shippingAllowancePercentageBps?: number;
      shippingDestinationSnapshot: AddressSnapshot;
      quantityRequested: number;
      orderIdsOverride?: readonly OrderId[];
    }>,
    context: EventStoreContext,
  ) => {
    const shippingRates = await deps.shippingRatesResolver();
    const taxAdjustedPlan = await buildAcceptedOfferPlan(params, shippingRates);
    const result = await createOrdersFromPlan(
      params.buyerAccountId,
      { ...taxAdjustedPlan, offerIds: [params.offerId] },
      normalizeAddressSnapshot(params.shippingDestinationSnapshot, "Shipping destination"),
      context,
      params.orderIdsOverride,
    );
    // An accepted Offer may exceed the limit, so this never happens; without it the sale would be lost silently.
    if (result.rejectedSellerAccountIds.length > 0) throw new OrderingDomainError(sellerOrderCapacityReachedReason);
    return result;
  };

  const createOrdersFromAcceptedOfferBatch: OrderingOrderServices["createOrdersFromAcceptedOfferBatch"] = async (
    params,
    context,
  ) => {
    // One resolution for the whole batch: every offer's plan and every merge quotes the same revision.
    const shippingRates = await deps.shippingRatesResolver();
    const groupedByBuyerAndDestination = new Map<
      string,
      {
        buyerAccountId: AccountId;
        shippingDestinationSnapshot: AddressSnapshot;
        offerIds: Set<string>;
        drafts: SellerOrderDraft[];
      }
    >();
    // Inventory cancels a whole order when it can't reserve one of its lines. An offer whose stock looks gone
    // therefore gets an order of its own, so that the batch's other offers keep theirs.
    const unheldQuantities = new Map<string, number>();
    const draftsWithoutStock = new Map<SellerOrderDraft, string>();

    for (const offer of params.offers) {
      const shippingDestinationSnapshot = normalizeAddressSnapshot(
        offer.shippingDestinationSnapshot,
        "Shipping destination",
      );
      const plan = await buildAcceptedOfferPlan(
        {
          ...offer,
          offerId: params.acceptanceBatchId,
        },
        shippingRates,
      );
      const unheldQuantity = unheldQuantities.get(offer.inventoryItemId) ?? plan.unheldQuantity;
      const inStock = offer.quantityRequested <= unheldQuantity;
      unheldQuantities.set(offer.inventoryItemId, inStock ? unheldQuantity - offer.quantityRequested : unheldQuantity);
      for (const planned of plan.orderDrafts) {
        const draft = { ...planned, sourceReferenceId: params.acceptanceBatchId };
        if (!inStock) draftsWithoutStock.set(draft, offer.offerId);
        const groupKey = [
          offer.buyerAccountId,
          orderAddressKey(shippingDestinationSnapshot, "Shipping destination"),
        ].join("|");
        const group = groupedByBuyerAndDestination.get(groupKey) ?? {
          buyerAccountId: offer.buyerAccountId,
          shippingDestinationSnapshot,
          offerIds: new Set<string>(),
          drafts: [],
        };
        group.offerIds.add(offer.offerId);
        const drafts = group.drafts;
        drafts.push(draft);
        groupedByBuyerAndDestination.set(groupKey, {
          ...group,
          drafts,
        });
      }
    }

    const orderIds: OrderId[] = [];
    for (const group of groupedByBuyerAndDestination.values()) {
      const mergedBySeller = new Map<string, SellerOrderDraft>();

      for (const draft of group.drafts) {
        const sellerOriginKey = [
          draft.sellerAccountId,
          orderAddressKey(draft.shippingOriginSnapshot, "Shipping origin"),
          draftsWithoutStock.get(draft) ?? "",
        ].join("|");
        const existing = mergedBySeller.get(sellerOriginKey);
        if (!existing) {
          mergedBySeller.set(sellerOriginKey, draft);
          continue;
        }

        const lines = [...existing.lines, ...draft.lines];
        const reservations = [...existing.reservations, ...draft.reservations];
        const itemSubtotalAmount = addMoneyAmounts(existing.itemSubtotalAmount, draft.itemSubtotalAmount);
        const listingIds = new Set(lines.map((line) => line.listingId));
        const quantity = lines.reduce((sum, line) => sum + line.quantity, 0);
        const postagePolicy = await postagePolicyResolver();
        const packagePlan = buildPackagePlan({
          shippingOption: draft.shippingOption,
          itemSubtotalAmount,
          postagePolicy,
          lines: lines.map((line) => ({
            productId: line.productId,
            quantity: line.quantity,
            measure: line.productMeasureSnapshot,
          })),
        });
        if (packagePlan.missingProductIds.length > 0) {
          throw new OrderingDomainError("Product measurements are required before checkout can be confirmed.");
        }
        const quote = deps.shippingQuotePolicy.quote({
          sellerAccountId: draft.sellerAccountId,
          shippingOption: draft.shippingOption,
          itemSubtotalAmount,
          quantity,
          listingCount: listingIds.size,
          packagePlan,
          shippingRates,
        });
        const shippingAllowancePercentageBps = planShippingAllowanceBps(lines);
        const shippingEconomics = calculateOrderFulfillmentEconomics({
          itemSubtotalAmount,
          shippingBaseAmount: quote.baseAmount,
          shippingAllowancePercentageBps,
        });
        mergedBySeller.set(sellerOriginKey, {
          ...existing,
          itemSubtotalAmount,
          shippingBaseAmount: shippingEconomics.shippingBaseAmount,
          shippingDiscountAmount: shippingEconomics.shippingDiscountAmount,
          shippingAllowanceAmount: shippingEconomics.shippingAllowanceAmount,
          shippingOverageAmount: shippingEconomics.shippingOverageAmount,
          sellerShippingPayoutAmount: shippingEconomics.sellerShippingPayoutAmount,
          protectionAmount: shippingEconomics.protectionAmount,
          protectionAllowanceAmount: shippingEconomics.protectionAllowanceAmount,
          protectionOverageAmount: shippingEconomics.protectionOverageAmount,
          shippingChargeAmount: shippingEconomics.shippingChargeAmount,
          shippingPlanSnapshot: quote.packagePlan ?? packagePlan,
          shippingRates,
          salesTaxAmount: "0.00",
          totalAmount: addMoneyAmounts(itemSubtotalAmount, shippingEconomics.shippingChargeAmount),
          lines,
          reservations,
        });
      }

      const taxAdjustedPlan = await applyTaxToPlan(
        {
          orderDrafts: [...mergedBySeller.values()],
          totalAmount: 0n,
          itemSubtotalAmount: 0n,
          orderCount: mergedBySeller.size,
        },
        group.buyerAccountId,
        group.shippingDestinationSnapshot,
        taxQuoteResolver,
      );
      const buyerOrderResult = await createOrdersFromPlan(
        group.buyerAccountId,
        { ...taxAdjustedPlan, offerIds: [...group.offerIds] },
        group.shippingDestinationSnapshot,
        context,
      );
      if (buyerOrderResult.rejectedSellerAccountIds.length > 0) {
        throw new OrderingDomainError(sellerOrderCapacityReachedReason);
      }
      orderIds.push(...buyerOrderResult.orderIds);
    }

    return { orderIds };
  };

  return {
    commandHandler,
    previewCheckoutFulfillment: async (params) => {
      assertCheckoutLines(params.lines);
      const optimizationGoal = params.optimizationGoal ?? "lowest-total";
      const unavailableLines: Array<CheckoutFulfillmentPreview["unavailableLines"][number]> = [];
      const readyLines: CheckoutOrderLineSnapshot[] = [];
      const ownHoldIds = ((await deps.checkoutHoldReader?.(params)) ?? []).map((hold) => hold.holdId);
      const lockedSupply = new Map<CheckoutOrderLineSnapshot, DemandAllocation>();
      const optimizedSupply = new Map<string, readonly MarketplaceSupplyCandidate[]>();

      for (const [index, line] of params.lines.entries()) {
        const lineKey = checkoutLineKey(line, index);
        try {
          if (isLockedCheckoutLine(line)) {
            const lockedListingId = (line.lockedListingId ?? line.listingId ?? "").trim();
            const candidate = lockedListingId
              ? await getOrderingSupplyCandidateByListingId(deps.db, lockedListingId, { ownHoldIds })
              : null;
            if (!candidate || !hasShippingOrigin(candidate)) {
              unavailableLines.push({
                lineKey,
                catalogItemId: line.catalogItemId as CatalogItemId,
                productId: line.productId as ProductKey,
                itemTitle: line.itemTitle,
                productSummary: line.productSummary,
                quantity: line.quantity,
                reason: "Locked listing is unavailable.",
              });
              continue;
            }
            if (candidate.productId !== line.productId.trim()) {
              unavailableLines.push({
                lineKey,
                catalogItemId: line.catalogItemId,
                productId: line.productId,
                itemTitle: line.itemTitle,
                productSummary: line.productSummary,
                quantity: line.quantity,
                reason: "Locked listing does not match this product.",
              });
              continue;
            }
            if (candidate.availableQuantity < line.quantity) {
              unavailableLines.push({
                lineKey,
                catalogItemId: line.catalogItemId,
                productId: line.productId,
                itemTitle: line.itemTitle,
                productSummary: line.productSummary,
                quantity: line.quantity,
                reason: "Locked listing has insufficient quantity.",
              });
              continue;
            }
            const limitedCandidates = await applyPurchaseLimitAvailability(
              deps.db,
              params.buyerAccountId,
              [candidate],
              params.sourceType,
              params.checkoutSessionId,
            );
            const allowedQuantity = limitedCandidates[0]?.availableQuantity ?? candidate.availableQuantity;
            if (allowedQuantity < line.quantity) {
              unavailableLines.push({
                lineKey,
                catalogItemId: line.catalogItemId,
                productId: line.productId,
                itemTitle: line.itemTitle,
                productSummary: line.productSummary,
                quantity: line.quantity,
                reason: listingPurchaseLimitReachedReason,
              });
              continue;
            }
            lockedSupply.set(line, { candidate, quantity: line.quantity });
          } else {
            const candidates = await applyPurchaseLimitAvailability(
              deps.db,
              params.buyerAccountId,
              (
                await listOrderingSupplyCandidates(
                  deps.db,
                  {
                    catalogItemId: line.catalogItemId as CatalogItemId,
                    productId: line.productId as ProductKey,
                    itemTitle: line.itemTitle,
                    itemSubtitle: line.itemSubtitle,
                    selectedOptions: line.selectedOptions,
                    productSummary: line.productSummary,
                    quantity: line.quantity,
                  },
                  ownHoldIds,
                )
              ).filter(hasShippingOrigin),
              params.sourceType,
              params.checkoutSessionId,
            );
            const availableQuantity = candidates.reduce((sum, candidate) => sum + candidate.availableQuantity, 0);
            if (availableQuantity < line.quantity) {
              unavailableLines.push({
                lineKey,
                catalogItemId: line.catalogItemId,
                productId: line.productId,
                itemTitle: line.itemTitle,
                productSummary: line.productSummary,
                quantity: line.quantity,
                reason: "No active supply can fulfill this product.",
              });
              continue;
            }
            optimizedSupply.set(buildDemandSignature(line.productId), candidates);
          }
          readyLines.push(line);
        } catch (error) {
          // The buyer reads the reason, so only a refusal gives its own words.
          const isRefusal = error instanceof OrderingDomainError;
          if (!isRefusal)
            console.warn("[ordering] a checkout line could not be checked", {
              checkoutSessionId: params.checkoutSessionId,
              lineKey,
              error: error instanceof Error ? error.message : String(error),
            });
          unavailableLines.push({
            lineKey,
            catalogItemId: line.catalogItemId,
            productId: line.productId,
            itemTitle: line.itemTitle,
            productSummary: line.productSummary,
            quantity: line.quantity,
            reason: isRefusal ? error.message : "We couldn't check this item right now. Try again shortly.",
          });
        }
      }

      // Each line has enough stock on its own by now. Lines of one product share that stock, so they must also fit
      // together; the last ones give way.
      for (const product of new Set(readyLines.map((line) => buildDemandSignature(line.productId)))) {
        const lines = readyLines.filter((line) => buildDemandSignature(line.productId) === product);
        const candidates = optimizedSupply.get(product) ?? [];
        const fitTogether = () => {
          const locked = lines.flatMap((line) => lockedSupply.get(line) ?? []);
          const quantity = lines.reduce((sum, line) => sum + (lockedSupply.has(line) ? 0 : line.quantity), 0);
          const available = candidates.reduce((sum, candidate) => sum + candidate.availableQuantity, 0);
          return quantity <= available && !demandAllocations(quantity, candidates, locked).next().done;
        };
        const dropped: CheckoutOrderLineSnapshot[] = [];
        while (!fitTogether()) dropped.unshift(lines.pop()!);
        for (const line of dropped) {
          readyLines.splice(readyLines.indexOf(line), 1);
          unavailableLines.push({
            lineKey: checkoutLineKey(line, params.lines.indexOf(line)),
            catalogItemId: line.catalogItemId,
            productId: line.productId,
            itemTitle: line.itemTitle,
            productSummary: line.productSummary,
            quantity: line.quantity,
            reason: lockedSupply.has(line)
              ? "Locked listing has insufficient quantity."
              : "No active supply can fulfill this product.",
          });
        }
      }

      if (readyLines.length === 0) {
        const withoutRevision = {
          optimizationGoal,
          readyLineKeys: [],
          unavailableLineKeys: unavailableLines.map((line) => line.lineKey),
          sellerGroups: [],
          totals: {
            itemSubtotalAmount: "0.00",
            shippingAmount: "0.00",
            salesTaxAmount: "0.00",
            totalAmount: "0.00",
            packageCount: 0,
          },
          unavailableLines,
          materialChangeReasons: ["unavailable-lines"],
          authenticityCheckOffer: null,
        };
        return {
          ...withoutRevision,
          revision: previewRevision(withoutRevision),
        };
      }

      const demandOptions = await buildCheckoutDemandOptions(
        deps.db,
        params.buyerAccountId,
        readyLines,
        params.sourceType,
        params.checkoutSessionId,
        ownHoldIds,
        lockedSupply,
      );
      const postagePolicy = await postagePolicyResolver();
      const shippingRates = await deps.shippingRatesResolver();
      const plan = chooseBestPlan(
        demandOptions,
        params.shippingOption,
        deps.shippingQuotePolicy,
        postagePolicy,
        shippingRates,
        undefined,
        undefined,
        params.sourceType,
        params.checkoutSessionId,
        optimizationGoal,
      );
      await assertPlanPurchaseLimits(
        deps.db,
        params.buyerAccountId,
        plan,
        params.sourceType,
        params.checkoutSessionId,
        ownHoldIds,
      );
      const taxAdjustedPlan = await applyTaxToPlan(
        plan,
        params.buyerAccountId,
        params.shippingAddress ?? {
          name: "Checkout destination pending",
          line1: "Checkout preview destination pending",
          line2: null,
          city: "Unknown",
          state: "ZZ",
          postalCode: "00000",
          country: "US",
        },
        taxQuoteResolver,
      );

      const authenticityCheckOffer = await resolveAuthenticityCheckOffer(deps, taxAdjustedPlan);

      return planToPreview({
        plan: taxAdjustedPlan,
        sourceLines: readyLines,
        optimizationGoal,
        shippingDestinationSnapshot: params.shippingAddress ?? null,
        unavailableLines,
        authenticityCheckOptIn: params.authenticityCheckOptIn,
        authenticityCheckOffer,
      });
    },
    findCheckoutOrders: async (params) => {
      const claim = await getOrderSourceClaim(deps.db, params.sourceType, params.checkoutSessionId);
      const found = claim?.buyerAccountId === params.buyerAccountId ? await claimWithOrders(claim) : null;
      return found ? ordersOf(found) : { orderIds: [] };
    },
    createOrdersFromCheckout: async (params, context) => {
      assertCheckoutLines(params.lines);
      // The first buyer to order with a checkout keeps it, so it has to be the one Checkout started it for.
      const checkoutBuyer = (await deps.checkoutBuyerReader?.(params.checkoutSessionId)) ?? null;
      if (checkoutBuyer !== null && checkoutBuyer !== params.buyerAccountId) {
        throw new OrderingDomainError("Order source identity is already claimed by another buyer account.");
      }
      let existingClaim = await getOrderSourceClaim(deps.db, params.sourceType, params.checkoutSessionId);
      if (existingClaim?.status === "compensating" && existingClaim.buyerAccountId === params.buyerAccountId) {
        const compensatingClaim = existingClaim;
        await giveBackClaims(() =>
          finishOrderSourceCompensation(
            deps.db,
            compensatingClaim,
            async (client) => (await claimedOrderStreamStatus(compensatingClaim, client)).existingCount > 0,
            (sellerAccountId, client) => reconcileAndSignalSellerCapacity(sellerAccountId, context, client),
          ),
        );
        existingClaim = await getOrderSourceClaim(deps.db, params.sourceType, params.checkoutSessionId);
      }
      if (existingClaim) {
        if (existingClaim.buyerAccountId !== params.buyerAccountId) {
          throw new OrderingDomainError("Order source identity is already claimed by another buyer account.");
        }
        const completed = await completedOrderSourceResult(existingClaim);
        if (completed) {
          return completed;
        }
        const interruptedClaim = existingClaim;
        await giveBackClaims(() =>
          compensatePendingOrderSourceClaim(
            deps.db,
            interruptedClaim,
            async (client) => (await claimedOrderStreamStatus(interruptedClaim, client)).existingCount > 0,
            (sellerAccountId, client) => reconcileAndSignalSellerCapacity(sellerAccountId, context, client),
            interruptedOrderCreationAfterSeconds,
          ),
        );
        if (await getOrderSourceClaim(deps.db, params.sourceType, params.checkoutSessionId)) {
          throw new OrderingDomainError(orderCreationInProgressMessage);
        }
      }

      if (params.lines.length === 0) {
        throw new OrderingDomainError("Checkout must contain at least one line.");
      }

      // Resolved once: the stale-revision check below and the plan the order records quote the same rates.
      const shippingRates = await deps.shippingRatesResolver();
      // Checkout's own record says which holds this checkout has.
      const ownHolds = (await deps.checkoutHoldReader?.(params)) ?? [];
      const ownHoldIds = ownHolds.map((hold) => hold.holdId);
      const preview = await createOrderingOrderRuntime({
        ...deps,
        shippingRatesResolver: async () => shippingRates,
        checkoutHoldReader: async () => ownHolds,
      }).previewCheckoutFulfillment({
        ...params,
        authenticityCheckOptIn: Boolean(params.authenticityCheckOptIn?.selected),
      });
      if (preview.readyLineKeys.length === 0) {
        throw new OrderingDomainError("No checkout lines are currently fulfillable.");
      }
      if (
        params.fulfillmentPreviewRevision &&
        params.fulfillmentPreviewRevision !== preview.revision &&
        !params.acknowledgedMaterialChanges
      ) {
        throw new OrderingDomainError("Fulfillment changed. Review the latest checkout preview before continuing.");
      }
      const readyLines = params.lines.filter((line, index) =>
        preview.readyLineKeys.includes(checkoutLineKey(line, index)),
      );
      const askedLines = readyLines.map((line) => ({
        lineKey: checkoutLineKey(line, params.lines.indexOf(line)),
        productId: line.productId.trim(),
        listingId: isLockedCheckoutLine(line) ? (line.lockedListingId ?? line.listingId ?? "").trim() : null,
        quantity: line.quantity,
      }));
      const demandOptions = await buildCheckoutDemandOptions(
        deps.db,
        params.buyerAccountId,
        readyLines,
        params.sourceType,
        params.checkoutSessionId,
        ownHoldIds,
      );
      const postagePolicy = await postagePolicyResolver();
      const plan = chooseBestPlan(
        demandOptions,
        params.shippingOption,
        deps.shippingQuotePolicy,
        postagePolicy,
        shippingRates,
        undefined,
        undefined,
        params.sourceType,
        params.checkoutSessionId,
        params.optimizationGoal ?? "lowest-total",
        ownHolds,
      );
      await assertPlanPurchaseLimits(
        deps.db,
        params.buyerAccountId,
        plan,
        params.sourceType,
        params.checkoutSessionId,
        ownHoldIds,
      );
      if (params.customerAccountIsGuest && (await planHasAccountScopedPurchaseLimits(deps.db, plan, ownHoldIds))) {
        throw new OrderingDomainError(
          "Sign in is required to confirm checkout for listings with daily or customer purchase limits.",
          "account_sign_in_required",
        );
      }
      const shippingDestination = destinationOf(params.shippingAddress);
      const taxAdjustedPlan = await applyTaxToPlan(plan, params.buyerAccountId, shippingDestination, taxQuoteResolver);
      const authenticityPlan = await resolveAuthenticityCheckOptIn(
        deps,
        taxAdjustedPlan,
        params.authenticityCheckOptIn,
      );
      const proposedOrderIds =
        params.orderIdsOverride ?? taxAdjustedPlan.orderDrafts.map(() => createId("ord") as OrderId);
      if (proposedOrderIds.length !== taxAdjustedPlan.orderDrafts.length) {
        throw new OrderingDomainError("Order seed overrides must match the number of generated seller orders.");
      }
      // A refusal of the amounts comes before the first claim, so there is nothing to give back.
      taxAdjustedPlan.orderDrafts.forEach(sellerPayoutOf);
      const { outcome, claim: sourceClaim } = await claimOrderSource(deps.db, {
        sourceType: params.sourceType,
        sourceReferenceId: params.checkoutSessionId,
        buyerAccountId: params.buyerAccountId,
        orderIds: proposedOrderIds,
      });
      if (outcome === "existing") {
        const completed = await completedOrderSourceResult(sourceClaim);
        if (completed) {
          return completed;
        }
        throw new OrderingDomainError(orderCreationInProgressMessage);
      }

      let result: OrderingOrderCreationResult;
      try {
        await claimPlanPurchaseLimitUsage(
          deps.db,
          params.buyerAccountId,
          taxAdjustedPlan,
          (client) => lockPendingOrderSourceClaim(client, sourceClaim),
          ownHoldIds,
          (client) => renewOrderSourceClaim(client, sourceClaim),
        );
        result = await createOrdersFromPlan(
          params.buyerAccountId,
          taxAdjustedPlan,
          shippingDestination,
          context,
          proposedOrderIds,
          authenticityPlan,
          { claim: sourceClaim, lines: askedLines },
        );

        // Order Capacity enforcement (m127): per-group failure only --
        // an at-capacity seller in a multi-seller cart drops out (mirroring
        // how unavailable lines already get silently excluded above) while
        // the other sellers' groups still create orders. Only when every
        // group is at capacity does the buyer see a failure, the same shape
        // as "no active supply can fulfill this product."
        if (result.orderIds.length === 0 && result.rejectedSellerAccountIds.length > 0) {
          throw new OrderingDomainError("No checkout lines are currently fulfillable.");
        }
      } catch (error) {
        await giveBackClaims(
          () =>
            compensatePendingOrderSourceClaim(
              deps.db,
              sourceClaim,
              async (client) => (await claimedOrderStreamStatus(sourceClaim, client)).existingCount > 0,
              (sellerAccountId, client) => reconcileAndSignalSellerCapacity(sellerAccountId, context, client),
            ),
          error,
        );
        throw error;
      }

      return result;
    },
    createOrdersFromAcceptedOffer,
    createOrdersFromAcceptedOfferBatch,
    cancelPurchase: async (params, context) => {
      const order = await getPurchase(deps.db, params.orderId, params.buyerAccountId);
      if (!order) {
        throw new OrderingDomainError("Purchase not found.");
      }
      // A recorded payment without a terminal failure may still be captured, so its
      // holds stay until Payments reports the payment terminal; a client never decides.
      if (order.cancellation_unavailable_reason === "payment-unresolved") {
        throw new OrderingDomainError(
          "This purchase's payment is still being confirmed, so it cannot be cancelled until the payment completes or fails.",
        );
      }
      if (!isCancelableOrderStatus(order.status) && !order.self_service_cancellation_available) {
        throw new OrderingDomainError(
          paidOrderCancellationRefusal("Purchase", order.cancellation_unavailable_reason) ??
            "Only pending purchases can be cancelled.",
        );
      }

      const result = await cancelOrderAndReleaseLimits(
        params.orderId,
        order,
        { cancelledAt: new Date().toISOString(), reason: "buyer-cancelled" },
        context,
      );

      return { orderId: params.orderId, version: result.version };
    },
    cancelSale: async (params, context) => {
      const order = await getSale(deps.db, params.orderId, params.sellerAccountId);
      if (!order) {
        throw new OrderingDomainError("Sale not found.");
      }
      if (!isCancelableOrderStatus(order.status) && !order.self_service_cancellation_available) {
        throw new OrderingDomainError(
          paidOrderCancellationRefusal("Sale", order.cancellation_unavailable_reason) ??
            "Only pending sales can be cancelled.",
        );
      }

      const result = await cancelOrderAndReleaseLimits(
        params.orderId,
        order,
        { cancelledAt: new Date().toISOString(), reason: "seller-cancelled" },
        context,
      );

      return { orderId: params.orderId, version: result.version };
    },
    recordPaymentDeadlineStarted: async (params) => {
      if (params.orderIds.length === 0) {
        return 0;
      }
      const startedOrders = await deps.db.query<{
        order_id: string;
        pending_payment_at: string;
      }>(
        `SELECT order_id, pending_payment_at::text AS pending_payment_at
         FROM ordering_order_pages
         WHERE order_id = ANY($1)
           AND pending_payment_at IS NOT NULL`,
        [params.orderIds],
      );
      // An order's page can be behind the order. Payments only starts a payment for an order that awaits one, so
      // the order itself says since when.
      const onPages = new Set(startedOrders.rows.map((order) => order.order_id));
      for (const orderId of new Set(params.orderIds)) {
        if (onPages.has(orderId)) continue;
        const { state } = await repository.load(`ordering.order-${orderId}`);
        if (state.pendingPaymentAt) {
          startedOrders.rows.push({ order_id: orderId, pending_payment_at: state.pendingPaymentAt });
        }
      }
      let recorded = 0;

      for (const order of startedOrders.rows) {
        const deadline = resolveStartedPaymentDeadline(
          order.pending_payment_at,
          params.paymentStartedAt,
          params.paymentMethodCategory,
        );
        await deps.db.query(
          `INSERT INTO ordering_payment_deadline_inputs (
             order_id,
             payment_id,
             payment_method_category,
             payment_deadline_at,
             payment_deadline_policy,
             terminal_failure_at,
             failure_code,
             updated_at
           ) VALUES ($1, $2, $3, $4, $5, NULL, NULL, $6)
           ON CONFLICT (order_id) DO UPDATE
           SET payment_id = EXCLUDED.payment_id,
               payment_method_category = EXCLUDED.payment_method_category,
               payment_deadline_at = EXCLUDED.payment_deadline_at,
               payment_deadline_policy = EXCLUDED.payment_deadline_policy,
               terminal_failure_at = NULL,
               failure_code = NULL,
               updated_at = EXCLUDED.updated_at`,
          [
            order.order_id,
            params.paymentId,
            params.paymentMethodCategory ?? null,
            deadline.paymentDeadlineAt,
            deadline.paymentDeadlinePolicy,
            params.paymentStartedAt,
          ],
        );
        recorded += 1;
      }

      return recorded;
    },
    recordTerminalPaymentFailureDeadline: async (params) => {
      if (params.orderIds.length === 0) {
        return 0;
      }
      const deadline = resolveTerminalPaymentFailureDeadline(params.failedAt);
      const result = await deps.db.query(
        `INSERT INTO ordering_payment_deadline_inputs (
           order_id,
           payment_id,
           payment_method_category,
           payment_deadline_at,
           payment_deadline_policy,
           terminal_failure_at,
           failure_code,
           updated_at
         )
         SELECT
           order_id,
           $2,
           NULL,
           $3,
           $4,
           $5,
           $6,
           $5
         FROM unnest($1::text[]) AS order_id
         ON CONFLICT (order_id) DO UPDATE
         SET payment_id = EXCLUDED.payment_id,
             payment_deadline_at = EXCLUDED.payment_deadline_at,
             payment_deadline_policy = EXCLUDED.payment_deadline_policy,
             terminal_failure_at = EXCLUDED.terminal_failure_at,
             failure_code = EXCLUDED.failure_code,
             updated_at = EXCLUDED.updated_at`,
        [
          params.orderIds,
          params.paymentId,
          deadline.paymentDeadlineAt,
          deadline.paymentDeadlinePolicy,
          params.failedAt,
          params.failureCode ?? null,
        ],
      );

      return result.rowCount ?? params.orderIds.length;
    },
    sweepBreachedPaymentDeadlines: async (params, context) => {
      const now = normalizeSweepNow(params.now);
      const { candidates, nextCursor } = await listPendingPaymentOrdersPastDeadline(deps.db, {
        now,
        limit: params.limit,
        after: paymentDeadlineCursor,
      });
      const passEndsAt = performance.now() + PAYMENT_DEADLINE_PASS_BUDGET_MS;
      const nowMs = Date.parse(now);
      for (const [orderId, { recheckAt }] of openPayments) {
        if (recheckAt <= nowMs) openPayments.delete(orderId);
      }
      let checked = 0;
      let unreachableAt: number | null = null;
      let cancelled = 0;
      let progressed = 0;
      let failed = 0;
      const deferredByReason = Object.fromEntries(
        paymentDeadlineDeferralReasons.map((reason) => [reason, 0]),
      ) as Record<PaymentDeadlineDeferralReason, number>;
      const deferredOrders: { orderId: string; reason: PaymentDeadlineDeferralReason }[] = [];
      const defer = (orderId: string, reason: PaymentDeadlineDeferralReason) => {
        deferredByReason[reason] += 1;
        deferredOrders.push({ orderId, reason });
      };

      for (const candidate of candidates) {
        if (performance.now() >= passEndsAt) break;
        checked += 1;
        if (candidate.capture_received) {
          defer(candidate.order_id, "capture-not-applied");
          continue;
        }
        // A new payment or a changed deadline is checked at once.
        const paymentKey = `${candidate.payment_id} ${candidate.payment_deadline_at}`;
        if (openPayments.get(candidate.order_id)?.paymentKey === paymentKey) {
          defer(candidate.order_id, "payment-open");
          continue;
        }
        if (unreachableAt !== null && candidate.payment_id) {
          defer(candidate.order_id, "processor-unreachable");
          continue;
        }

        try {
          const payment = await params.reconcilePayment(
            {
              orderId: candidate.order_id,
              buyerAccountId: candidate.buyer_account_id,
              ...(candidate.payment_id ? { paymentId: candidate.payment_id } : {}),
            },
            context,
          );
          if (payment === "captured") {
            defer(candidate.order_id, "capture-not-received");
            continue;
          }
          if (payment === "payment-open") {
            openPayments.set(candidate.order_id, { paymentKey, recheckAt: nowMs + OPEN_PAYMENT_RECHECK_MS });
          }
          if (payment === "processor-unreachable") unreachableAt ??= checked - 1;
          if (payment === "capture-not-recorded" || payment === "payment-open" || payment === "processor-unreachable") {
            defer(candidate.order_id, payment);
            continue;
          }
          if (payment !== "not-captured") {
            throw new Error("Payment reconciliation did not return a deadline decision.");
          }
        } catch {
          // Only an answer that nothing was or can still be captured cancels an order, however long it takes.
          defer(candidate.order_id, "payment-unverified");
          continue;
        }

        try {
          // Checking the payment takes time, so decide from the order as it is now.
          const current = await getPendingPaymentOrderPastDeadline(deps.db, { now, orderId: candidate.order_id });
          if (!current) {
            progressed += 1;
            continue;
          }
          if (current.capture_received) {
            defer(candidate.order_id, "capture-not-applied");
            continue;
          }
          if (current.payment_id !== candidate.payment_id) {
            defer(candidate.order_id, "payment-unverified");
            continue;
          }
          const result = await cancelOrderAndReleaseLimits(
            candidate.order_id,
            await getOrderPurchaseLimitReleaseInput(deps.db, candidate.order_id),
            { cancelledAt: now, reason: "payment-deadline" },
            context,
          );
          if (result.storedEvents.length > 0) cancelled += 1;
          else progressed += 1;
        } catch (error) {
          if (isPaymentDeadlineRaceProgression(error)) {
            progressed += 1;
            continue;
          }
          failed += 1;
          defer(candidate.order_id, "cancel-failed");
        }
      }
      // The next pass goes on after the order that got no answer, or after the last one checked, so no order holds
      // back the ones behind it.
      const resumeAfter = unreachableAt ?? checked - 1;
      paymentDeadlineCursor = resumeAfter < candidates.length - 1 ? candidates[resumeAfter]! : nextCursor;

      return {
        checked,
        notReached: candidates.length - checked,
        cancelled,
        progressed,
        deferred: deferredOrders.length,
        deferredByReason,
        deferredOrders,
        failed,
      };
    },
    cancelOrdersLostInDispute: createLostDisputeCancellation(deps.db, async (orderId, cancellation, context) =>
      cancelOrderAndReleaseLimits(
        orderId,
        await getOrderPurchaseLimitReleaseInput(deps.db, orderId),
        cancellation,
        context,
      ),
    ),
    cancelOrdersRefundedInFull: createRefundedOrderCancellation(deps.db, async (orderId, cancellation, context) =>
      cancelOrderAndReleaseLimits(
        orderId,
        await getOrderPurchaseLimitReleaseInput(deps.db, orderId),
        cancellation,
        context,
      ),
    ),
    releaseInterruptedOrderCreations: createInterruptedOrderRelease(
      deps.db,
      async (claim, client) => (await claimedOrderStreamStatus(claim, client)).existingCount > 0,
      reconcileAndSignalSellerCapacity,
    ),
    listPurchases: (params) => listPurchases(deps.db, params),
    getPurchase: (orderId, buyerAccountId) =>
      getPurchaseWithDeliverySummary(deps.db, orderId, buyerAccountId, deps.listingPhotoDelivery),
    getPurchaseListSummary: (buyerAccountId) => getPurchaseListSummary(deps.db, buyerAccountId),
    listAcceptedOfferOrders: (params) => listAcceptedOfferOrders(deps.db, params),
    listSales: (params) => listSales(deps.db, params),
    getSale: (orderId, sellerAccountId) => getSale(deps.db, orderId, sellerAccountId, deps.listingPhotoDelivery),
    getSaleListSummary: (sellerAccountId) => getSaleListSummary(deps.db, sellerAccountId),
    getSellerOpenOrderCount: (sellerAccountId) => loadSellerOpenOrderCount(deps.db, sellerAccountId),
    getOrderReviewOpportunity: (orderId, authorAccountId) =>
      getOrderingOrderReviewOpportunity(deps.db, { orderId, authorAccountId }),
    reconcileSellerOrderCapacitySignal: (sellerAccountId, context) =>
      reconcileAndSignalSellerCapacity(sellerAccountId, context),
    backfillSellerOpenOrderClaims: async (context) => {
      const sellerAccountIds = await backfillSellerOpenOrderClaimsLedger(deps.db);
      for (const sellerAccountId of sellerAccountIds) {
        await reconcileAndSignalSellerCapacity(sellerAccountId, context);
      }
      return { sellerAccountIds };
    },
    cleanupAuthority,
    projectors: [
      createProjectionHandlerSet({
        projectionName: "ordering-order-projection",
        handlers: buildOrderingOrderProjectionHandlers(deps.db, {
          onOrderCapacityReleased: ({ sellerAccountId, context }) =>
            reconcileAndSignalSellerCapacity(sellerAccountId, context),
        }),
      }),
      createProjectionHandlerSet({
        projectionName: "ordering-order-review-opportunity-projection",
        handlers: buildOrderingReputationProjectionHandlers(deps.db),
      }),
      createProjectionHandlerSet({
        projectionName: ORDERING_TRANSACTIONAL_EMAIL_PROJECTION,
        handlers: buildOrderingTransactionalEmailProjectionHandlers(
          notificationOutbox,
          ORDERING_TRANSACTIONAL_EMAIL_PROJECTION,
        ),
      }),
    ],
  };
}

/** Why a paid order can no longer be cancelled here, or null when the order was never paid. */
function paidOrderCancellationRefusal(order: "Purchase" | "Sale", reason: string | null) {
  switch (reason) {
    case "fulfillment-pending":
      return `${order} cancellation is not ready yet because its shipment is still being set up. Try again in a few minutes, and contact support if this does not change.`;
    case "shipment-cancelled":
      return `${order} cancellation is now handled through support because its shipment was cancelled.`;
    case "fulfillment-started":
      return `${order} cancellation is now handled through support because fulfillment has started.`;
    default:
      return null;
  }
}

function isCancelableOrderStatus(status: OrderStatus | string) {
  return status === "pending-payment" || status === "pending-reservation";
}
