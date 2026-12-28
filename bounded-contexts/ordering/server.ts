export { getActivePolicy } from "./features/postage-policies/api/runtime";
export { createOrderingRequestApiClient } from "./support/request-support/api-client";
export type { CheckoutFulfillmentPreview } from "./features/orders/api/contracts";
export { createMountedOrderingApiBindings } from "./support/runtime-support/mounted-api-bindings";
export { resolveOrderRecipient, resolveShipmentOrderId } from "./features/orders/read-model/queries";
/** Holds an open Order place for each Offer Marketplace is about to accept; the API host binds it to Marketplace. */
export { createOfferOrderAdmission } from "./features/orders/api/offer-order-admission";
/** Orders kept past their payment deadline, for Platform Operations' `listOrdersPastPaymentDeadline` host port. */
export { listOrdersPastPaymentDeadline } from "./features/orders/read-model/queries";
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
export {
  ORDER_CLEANUP_AUTHORITY_MAX_HOLDS,
  ORDER_CLEANUP_AUTHORITY_MAX_SOURCE_ORDER_IDS,
  ORDER_CLEANUP_AUTHORITY_SCHEMA_VERSION,
  assertOrderingInventoryCleanupAuthorityCapability,
  createOrderingInventoryCleanupAuthorityCapability,
  governedOrderReleaseReason,
} from "./features/orders/api/cleanup-authority";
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
export { shippingRatesPolicy } from "./features/orders/domain/shipping-rates";
export { createLocalTaxQuoteResolver, zeroTaxQuoteResolver } from "./features/tax-quotes/domain/tax-quote";
export {
  createTaxQuoteHostPort,
  productionTaxQuoteProviderMissingMessage,
} from "./features/tax-quotes/domain/required-tax-quotes";
export type {
  LocalTaxRule,
  TaxDestinationAddress,
  TaxQuote,
  TaxQuoteInput,
  TaxQuoteResolver,
} from "./features/tax-quotes/domain/tax-quote";

export type { OrderingServices } from "./support/runtime-support/services";

export { createOrderingPaymentDeadlineSweepRunners } from "./support/runtime-support/worker-jobs";
export { createOrderingPolicyConsoleSource } from "./support/runtime-support/policy-console-source";
