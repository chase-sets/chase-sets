export type { ChannelPickPorts } from "./features/channel-fulfillment/api/pick-contract";
export type { ChannelPackagePlanPorts } from "./features/channel-fulfillment/api/package-plan-ports";
export type { ChannelAddressPort, ChannelLabelFunding } from "./features/channel-fulfillment/api/postage-contract";
export {
  createSellerShippingSetupServices,
  createSellerCheckoutReadinessReader,
} from "./features/seller-checkout-readiness/api/runtime";
export type {
  SellerShippingSetupServices,
  SellerShippingOriginResolution,
} from "./features/seller-checkout-readiness/api/runtime";
export type { SellerShippingOrigin } from "./features/seller-checkout-readiness/domain/shipping-setup";
export type {
  SellerCheckoutReadinessOwner,
  SellerCheckoutReadinessKey,
  SellerCheckoutReadinessReader,
  SellerCheckoutReadinessResult,
} from "./features/seller-checkout-readiness/domain/contract";
/**
 * Support-safe shipment-by-reference lookups for the unified
 * support-reference router, assembled in the `platform-api` composition
 * root behind Platform Operations' `supportReferenceLookupCrossContext`
 * host port -- Platform Operations never imports Fulfillment's domain code directly.
 */
export {
  lookupShipmentBySupportId,
  lookupShipmentBySupportReference,
} from "./features/shipments/read-model/support-lookup";
export type { FulfillmentSupportLookupRow } from "./features/shipments/read-model/support-lookup";
/** The order a shipment is for, for the order updates `platform-worker` binds to Auth. */
export { readShipmentOrderId } from "./features/shipments/api/shipment-order";
export { createShipByAttentionSourceFromReadModel } from "./features/shipments/read-model/seller-attention-source";
export { readOrderPostage, type OrderPostage } from "./features/channel-fulfillment/read-model/order-postage";
export { createChannelOrderAttentionSource } from "./features/channel-fulfillment/read-model/seller-attention-source";

export {
  createFulfillmentShipmentGroupAdmissionAuthority,
  type FulfillmentServices,
} from "./support/runtime-support/services";

export {
  createFulfillmentCarrierEventRetryRunners,
  createFulfillmentChannelLabelPurchaseReconciliationRunners,
  createFulfillmentPostageOperationReconciliationRunners,
  createFulfillmentPostageLabelVoidReconciliationRunners,
  createFulfillmentReturnShipmentDeadlineSweepRunners,
  createFulfillmentReturnLabelPurchaseReconciliationRunners,
  createFulfillmentSupportReturnLabelRunners,
} from "./support/runtime-support/worker-jobs";
