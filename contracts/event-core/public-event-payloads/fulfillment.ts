// Fulfillment-owned public event payloads.
import type { AddressSnapshot } from "../../primitives/address-snapshot";
import type { ProductKey } from "../../primitives/catalog-identity";
import type { AccountId, CatalogItemId, OrderId, ShipmentId, TypedUlid } from "../../primitives/typed-ids";
import type { PackagePlan } from "../../product-measures";
import type { ChannelOrderFulfillmentAcceptedPayload } from "./channels";

export type ChannelFulfillmentRecordSnapshot = Omit<ChannelOrderFulfillmentAcceptedPayload, "accountId"> &
  Readonly<{
    channelFulfillmentRecordId: string;
    sellerAccountId: string;
    createdAt: string;
    origins: readonly Readonly<{ storageLocationId: string; shipFrom: AddressSnapshot | null }>[];
    packagePlan: PackagePlan;
    exceptions: readonly ("ship-from-unresolved" | "missing-product-measures")[];
  }>;

export type ChannelFulfillmentRecordCreatedPayload =
  | ChannelFulfillmentRecordSnapshot
  | (Pick<ChannelFulfillmentRecordSnapshot, "channelFulfillmentRecordId" | "sellerAccountId" | "createdAt"> &
      Readonly<{ partCount: number; snapshotSha256: string }>);

export type ChannelFulfillmentChangePayload = Readonly<{
  channelFulfillmentRecordId: string;
  sellerAccountId: string;
  providerStatus: "cancelled" | "refunded";
  changedAt: string;
}>;

export type ChannelFulfillmentRecordDispatchedPayload = Readonly<{
  channelFulfillmentRecordId: string;
  sellerAccountId: string;
  packageId: string;
  labelReference: string;
  trackingIdentifier: string | null;
  dispatchedAt: string;
}>;

/** Durable package lifecycle facts. A package is keyed by the postage batch purchase. */
export type ChannelPackageLifecycleBase = Readonly<{
  packageId: string;
  batchId: string;
  purchaseRecordId: string;
  sellerAccountId: string;
  occurredAt: string;
  packageVersion: number;
}>;

export type ChannelPackagePackedPayload = ChannelPackageLifecycleBase &
  Readonly<{
    mode: "all" | "line";
    members: readonly Readonly<{
      recordId: string;
      externalOrderReference: string;
      lines: readonly Readonly<{ lineId: string; quantity: number; packedQuantity: number }>[];
    }>[];
  }>;

export type ChannelPackageDispatchedPayload = ChannelPackageLifecycleBase &
  Readonly<{
    labelReference: string;
    trackingIdentifier: string | null;
    /** Optional for historical dispatch facts that predate public tracking URLs. */
    publicTrackingUrl?: string | null;
    carrierName: string | null;
    providerMode: "test" | "production";
    members: readonly Readonly<{
      recordId: string;
      externalOrderReference: string;
      /** The paired Channels connection that owns this external order. */
      connectionId?: string;
      providerKey?: string;
      kind: "tracking" | "shipped-no-tracking";
      attemptKey: string;
      state: "pending" | "not-sent";
      reason?: string;
      lines: readonly Readonly<{ lineId: string; packedQuantity: number }>[];
    }>[];
  }>;

export type ChannelPackageWriteBackPayload = ChannelPackageLifecycleBase &
  Readonly<{
    recordId: string;
    externalOrderReference: string;
    labelReference: string;
    attemptKey: string;
    kind: "tracking" | "shipped-no-tracking";
    state: "applied" | "rejected" | "unknown";
    reason?: string;
    operationId?: string;
  }>;

/** The channels Chase Sets can mark an order shipped on. */
export type TrackedChannel = "tcgplayer" | "ebay";

export type ChannelPackageWriteBackRetryQueuedPayload = ChannelPackageLifecycleBase &
  Readonly<{
    recordId: string;
    externalOrderReference: string;
    labelReference: string;
    attemptKey: string;
    kind: "tracking" | "shipped-no-tracking";
    connectionId: string;
    providerKey: TrackedChannel;
    carrierName?: string;
    trackingIdentifier?: string;
    publicTrackingUrl?: string | null;
  }>;

export type FulfillmentShipmentLinePayload = Readonly<{
  lineId: TypedUlid<"spl">;
  orderLineId: string;
  catalogItemId: CatalogItemId;
  productId: ProductKey;
  itemTitle: string;
  itemSubtitle: string | null;
  productSummary: string | null;
  quantity: number;
  packingConfirmedQuantity: number;
  packingConfirmedAt: string | null;
}>;

export type FulfillmentAddressOverrideAuditPayload = Readonly<{
  originalSenderSnapshot: AddressSnapshot;
  submittedSenderAddress: AddressSnapshot;
  originalRecipientSnapshot: AddressSnapshot;
  submittedRecipientAddress: AddressSnapshot;
  changedSide: "sender" | "recipient" | "both";
  reason: string;
  actor: string;
  timestamp: string;
}>;

export type FulfillmentShipmentCreatedPayload = Readonly<{
  shipmentId: ShipmentId;
  orderId: OrderId;
  buyerAccountId: AccountId;
  sellerAccountId: AccountId;
  shippingOption: string;
  shippingDestinationSnapshot: AddressSnapshot;
  shippingOriginSnapshot: AddressSnapshot;
  shippingPlanSnapshot: PackagePlan | null;
  lines: readonly FulfillmentShipmentLinePayload[];
  createdAt: string;
}>;

export type FulfillmentShipmentPackingStartedPayload = Readonly<{
  shipmentId: ShipmentId;
  orderId: OrderId;
  buyerAccountId: AccountId;
  sellerAccountId: AccountId;
  startedAt: string;
}>;

export type FulfillmentShipmentPackagePreparedPayload = Readonly<{
  shipmentId: ShipmentId;
  packageCount: number;
  preparedAt: string;
}>;

export type FulfillmentShipmentLabelAttachedPayload = Readonly<{
  shipmentId: ShipmentId;
  shippingMethod: "standard" | "expedited" | "priority" | "insured";
  carrierName: string;
  labelReference: string;
  labelDocumentUrl: string | null;
  trackingIdentifier: string;
  postageProviderName: string | null;
  postageProviderMode: string | null;
  postageProviderShipmentId: string | null;
  postageProviderLabelId: string | null;
  postageRateId: string | null;
  postageServiceLevel: string | null;
  postageAmountCents: number | null;
  postageCurrency: string | null;
  addressOverrideAudit: FulfillmentAddressOverrideAuditPayload | null;
  attachedAt: string;
}>;

type HistoricalFulfillmentShipmentLabelRefundStatusRecordedPayload = Readonly<{
  shipmentId: ShipmentId;
  postageProviderLabelId?: never;
  refundStatus: string;
  refundReference: string | null;
  resolvedAt: string;
}>;

type CurrentFulfillmentShipmentLabelRefundStatusRecordedPayload = Readonly<{
  shipmentId: ShipmentId;
  postageProviderLabelId: string;
  refundStatus: string;
  refundReference: string | null;
  resolvedAt: string;
}>;

/** Historical facts omit the label identity; every current publisher includes the complete original-label fact. */
export type FulfillmentShipmentLabelRefundStatusRecordedPayload =
  | HistoricalFulfillmentShipmentLabelRefundStatusRecordedPayload
  | CurrentFulfillmentShipmentLabelRefundStatusRecordedPayload;

type HistoricalFulfillmentShipmentDispatchedPayload = Readonly<{
  shipmentId: ShipmentId;
  orderId?: never;
  buyerAccountId?: never;
  sellerAccountId?: never;
  trackingIdentifier?: never;
  dispatchedAt: string;
}>;

type EnrichedFulfillmentShipmentDispatchedPayload = Readonly<{
  shipmentId: ShipmentId;
  orderId: OrderId;
  buyerAccountId: AccountId;
  sellerAccountId: AccountId;
  trackingIdentifier: string | null;
  dispatchedAt: string;
}>;

/**
 * Dispatch routing was added atomically after the fact name was already durable.
 * Historical events contain neither routing field; current publishers contain all
 * four. Partial enrichment is not a valid historical shape.
 */
export type FulfillmentShipmentDispatchedPayload =
  | HistoricalFulfillmentShipmentDispatchedPayload
  | EnrichedFulfillmentShipmentDispatchedPayload;

export type FulfillmentShipmentDeliveredPayload = Readonly<{
  shipmentId: ShipmentId;
  orderId: OrderId;
  buyerAccountId: AccountId;
  shippingDestinationSnapshot: AddressSnapshot;
  trackingIdentifier: string | null;
  deliveredAt: string;
}>;

export type FulfillmentShipmentCancelledPayload = Readonly<{
  shipmentId: ShipmentId;
  orderId: OrderId;
  buyerAccountId: AccountId;
  sellerAccountId: AccountId;
  cancelledAt: string;
}>;

export type {
  FulfillmentShipmentGroupAdmissionReservedPayload,
  FulfillmentShipmentGroupAdmissionRejectedPayload,
  FulfillmentShipmentGroupAdmissionCommittedPayload,
  FulfillmentShipmentGroupAdmissionReleasedPayload,
} from "../../order-groups/index";
import type { OrderGroupEventPayloads } from "../../order-groups/index";

export type FulfillmentEventPayloads = Readonly<{
  "fulfillment.channel-fulfillment-record.created": ChannelFulfillmentRecordCreatedPayload;
  "fulfillment.channel-fulfillment-record.cancelled": ChannelFulfillmentChangePayload;
  "fulfillment.channel-fulfillment-record.provider-change-flagged": ChannelFulfillmentChangePayload;
  "fulfillment.channel-fulfillment-record.dispatched": ChannelFulfillmentRecordDispatchedPayload;
  "fulfillment.channel-fulfillment-record.quarantined": Readonly<{
    channelFulfillmentRecordId: string;
    quarantinedAt: string;
    reason: "projection-identity-mismatch";
  }>;
  "fulfillment.channel-package.packed": ChannelPackagePackedPayload;
  "fulfillment.channel-package.dispatched": ChannelPackageDispatchedPayload;
  "fulfillment.channel-package.write-back-recorded": ChannelPackageWriteBackPayload;
  "fulfillment.channel-package.write-back-retry-queued": ChannelPackageWriteBackRetryQueuedPayload;
  "fulfillment.shipment-group.admission-reserved": OrderGroupEventPayloads["fulfillment.shipment-group.admission-reserved"];
  "fulfillment.shipment-group.admission-rejected": OrderGroupEventPayloads["fulfillment.shipment-group.admission-rejected"];
  "fulfillment.shipment-group.admission-committed": OrderGroupEventPayloads["fulfillment.shipment-group.admission-committed"];
  "fulfillment.shipment-group.admission-released": OrderGroupEventPayloads["fulfillment.shipment-group.admission-released"];
  "fulfillment.shipment.created": FulfillmentShipmentCreatedPayload;
  "fulfillment.shipment.packing-started": FulfillmentShipmentPackingStartedPayload;
  "fulfillment.shipment.package-prepared": FulfillmentShipmentPackagePreparedPayload;
  "fulfillment.shipment.label-attached": FulfillmentShipmentLabelAttachedPayload;
  "fulfillment.shipment.label-refund-status-recorded": FulfillmentShipmentLabelRefundStatusRecordedPayload;
  "fulfillment.shipment.dispatched": FulfillmentShipmentDispatchedPayload;
  "fulfillment.shipment.delivered": FulfillmentShipmentDeliveredPayload;
  "fulfillment.shipment.cancelled": FulfillmentShipmentCancelledPayload;
}>;
