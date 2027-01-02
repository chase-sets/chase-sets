export { getActivePolicy } from "./features/postage-policies/api/runtime";
export { createOrderingRequestApiClient } from "./support/request-support/api-client";
export type { CheckoutFulfillmentPreview } from "./features/orders/api/contracts";
export { createMountedOrderingApiBindings } from "./support/runtime-support/mounted-api-bindings";
/** Whose order it is, for the order updates `platform-worker` binds to Auth. */
export { readOrderBuyer } from "./features/orders/api/order-buyer";
/** Holds an open Order place for each Offer Marketplace is about to accept; the API host binds it to Marketplace. */
export { createOfferOrderAdmission } from "./features/orders/api/offer-order-admission";
/** Postage and Order Protection in force, for Marketplace's price preview; the API host binds it. */
export { createOrderSaleTermsReader } from "./features/orders/api/order-sale-terms";
/** Orders kept past their payment deadline, for Platform Operations' `listOrdersPastPaymentDeadline` host port. */
export { listOrdersPastPaymentDeadline } from "./features/orders/read-model/queries";
/** Unshipped orders whose payment was lost in a dispute, for its `listOrdersHeldAfterLostDispute` host port. */
export { listOrdersHeldAfterLostDispute } from "./features/orders/read-model/queries";
/** A seller's paid orders, for the sale earnings `platform-api` assembles for Channels. */
export { readPaidSales, type PaidSale } from "./features/orders/read-model/paid-sales";
/**
 * Support-safe order-by-reference lookups for the unified support-reference
 * router, assembled in the `platform-api` composition root behind
 * Platform Operations' `supportReferenceLookupCrossContext` host port --
 * Platform Operations never imports Ordering's domain code directly.
 */
export { lookupOrderBySupportId, lookupOrderBySupportReference } from "./features/orders/read-model/support-lookup";
export type { OrderingSupportLookupRow } from "./features/orders/read-model/support-lookup";
/**
 * Ordering-owned cleanup-authority port and host capability. The
 * composition root binds Inventory's implementation to these Ordering-owned
 * types, so Ordering never depends on Inventory and a payload or identity
 * drift is a typecheck error rather than a runtime throw.
 */
export { createOrderingInventoryCleanupAuthorityCapability } from "./features/orders/api/cleanup-authority";
export type {
  OrderCleanupAuthorityReport,
  OrderCleanupAuthorityState,
  OrderingInventoryCleanupAuthorityCapability,
  OrderingInventoryCleanupAuthorityPort,
  OrderingInventoryHoldAuthority,
  OrderingInventoryHoldSourceLookup,
  OrderingInventoryReservationAuthority,
} from "./features/orders/api/cleanup-authority";
export type { OrderingOrderServices, ReconcileOrderPaymentBeforeDeadline } from "./features/orders/api/runtime";
export {
  createTaxQuoteHostPort,
  productionTaxQuoteProviderMissingMessage,
} from "./features/tax-quotes/domain/required-tax-quotes";
export type {
  TaxDestinationAddress,
  TaxQuote,
  TaxQuoteInput,
  TaxQuoteResolver,
} from "./features/tax-quotes/domain/tax-quote";

export type { OrderingServices } from "./support/runtime-support/services";

export {
  createOrderingInterruptedOrderRunners,
  createOrderingLostDisputeRunners,
  createOrderingPaymentDeadlineSweepRunners,
  createOrderingRefundedOrderRunners,
} from "./support/runtime-support/worker-jobs";
export type { ReadLostPaymentCoverage } from "./features/orders/api/lost-dispute-cancellation";
export type { ReadOrderRefundedInFull } from "./features/orders/api/refunded-order-cancellation";
export { createOrderingPolicyConsoleSource } from "./support/runtime-support/policy-console-source";
