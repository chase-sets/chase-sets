export type {
  ChannelPickPorts,
  ChannelPickList,
  ChannelPickRow,
  PickSelection,
  ReadyPickOrder,
} from "./features/channel-fulfillment/api/pick-contract";
export type { ChannelPackagePlanPorts } from "./features/channel-fulfillment/api/package-plan-ports";
export type { ChannelAddressPort, ChannelLabelFunding } from "./features/channel-fulfillment/api/postage-contract";
export {
  attachChannelPackageLabel,
  createChannelPackage,
  dispatchChannelPackage,
  packAllChannelPackage,
  packChannelPackage,
  packChannelPackageLines,
  packPackagesInLabelOrder,
  packagePackingSlip,
  recordPackageWriteBack,
  PackageShippingError,
} from "./features/channel-fulfillment/domain/package-shipping";
export type {
  ChannelPackage,
  PackageLabel,
  PackageLabelMode,
  PackageLine,
  PackageMember,
  PackagePackingState,
  PackagePackingSlip,
  PackageShippingErrorCode,
  PackageWriteBackHistory,
  PackageWriteBackIntent,
  PackageWriteBackKind,
  PackageWriteBackState,
} from "./features/channel-fulfillment/domain/package-shipping";
export {
  createSellerShippingSetupServices,
  createSellerCheckoutReadinessReader,
} from "./features/seller-checkout-readiness/api/runtime";
export type {
  SellerShippingSetupServices,
  SellerShippingSetupResult,
  SellerShippingOriginResolution,
} from "./features/seller-checkout-readiness/api/runtime";
export type {
  SellerShippingOrigin,
  SellerShippingSetupInput,
} from "./features/seller-checkout-readiness/domain/shipping-setup";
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
export { createShipByAttentionSourceFromReadModel } from "./features/shipments/read-model/seller-attention-source";
export { readOrderPostage, type OrderPostage } from "./features/channel-fulfillment/read-model/order-postage";
export { createChannelOrderAttentionSource } from "./features/channel-fulfillment/read-model/seller-attention-source";

export {
  createFulfillmentShipmentGroupAdmissionAuthority,
  type FulfillmentServices,
} from "./support/runtime-support/services";

export {
  createFulfillmentChannelLabelPurchaseReconciliationRunners,
  createFulfillmentPostageOperationReconciliationRunners,
  createFulfillmentPostageLabelVoidReconciliationRunners,
  createFulfillmentReturnShipmentDeadlineSweepRunners,
  createFulfillmentReturnLabelPurchaseReconciliationRunners,
  createFulfillmentSupportReturnLabelRunners,
} from "./support/runtime-support/worker-jobs";
