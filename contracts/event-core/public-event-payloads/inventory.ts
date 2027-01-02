// Inventory-owned public event payloads.
import type { AccountId, CheckoutSessionId, InventoryItemId } from "../../primitives/typed-ids";

export type InventoryReservationConfirmedPayload = Readonly<{
  orderId: string;
  reservationRequestId: string;
  holdId: string;
}>;

export type InventoryReservationRejectedPayload = Readonly<{
  orderId: string;
  reservationRequestId: string;
  reason: string;
}>;

export type InventoryReservationReleasedPayload = Readonly<{
  orderId: string;
  reservationRequestId: string;
  holdId: string;
  sellerAccountId: AccountId;
  releasedAt: string;
  releaseReason: InventoryHoldReleaseReason;
}>;

export const inventoryHoldPurposes = ["order", "manual", "checkout", "pos", "channel", "transfer"] as const;

export type InventoryHoldPurpose = (typeof inventoryHoldPurposes)[number];

export const inventoryHoldReleaseReasons = [
  "order-cancelled",
  "checkout-cancelled",
  "checkout-expired",
  "payment-deadline",
  "hold-collision",
  "manual",
  "superseded",
] as const;

export type InventoryHoldReleaseReason = (typeof inventoryHoldReleaseReasons)[number];

export type InventoryHoldOrderSourceRef = Readonly<{
  orderId: string;
  reservationRequestId: string;
}>;

export type InventoryHoldCheckoutSourceRef = Readonly<{
  checkoutSessionId: CheckoutSessionId;
  lineKey: string;
}>;

/** The order line of another channel, by the id its sale has in Inventory once it is recorded. */
export type InventoryHoldChannelSourceRef = Readonly<{
  channelSaleId: string;
}>;

export type InventoryHoldSourceRef =
  | InventoryHoldOrderSourceRef
  | InventoryHoldCheckoutSourceRef
  | InventoryHoldChannelSourceRef
  | null;

export type InventoryHoldPlacedPayload = Readonly<{
  holdId: string;
  accountId: AccountId;
  itemId: string;
  quantity: number;
  reason: string;
  notes: string | null;
  purpose: InventoryHoldPurpose;
  sourceRef: InventoryHoldSourceRef;
  expiresAt: string | null;
}>;

export type InventoryHoldReleasedPayload = Readonly<{
  holdId: string;
  releasedAt: string;
  releaseReason: InventoryHoldReleaseReason;
}>;

export type InventoryHoldConvertedPayload = Readonly<{
  holdId: string;
  convertedAt: string;
  purpose: "order";
  sourceRef: InventoryHoldOrderSourceRef;
  expiresAt: null;
}>;

export type InventoryHoldExpiredPayload = Readonly<{
  holdId: string;
  expiredAt: string;
}>;

export type InventoryHoldExtendedPayload = Readonly<{
  holdId: string;
  extendedAt: string;
  expiresAt: string;
  extensionCount: number;
}>;

export type InventoryHoldConsumedPayload = Readonly<{
  holdId: string;
  consumedAt: string;
  consumptionReason: string;
  sourceRef: InventoryHoldSourceRef;
}>;

export type InventoryHoldCollisionRecordedPayload = Readonly<{
  collisionId: string;
  accountId: AccountId;
  itemId: string;
  storageLocationId: string;
  reason: string;
  mode: "protect-orders" | "honor-offline";
  authorizedByRole: "manager" | "owner" | "platform-admin" | null;
  requestedQuantity: number;
  appliedQuantity: number;
  refusedQuantity: number;
  heldQuantity: number;
  availableQuantity: number;
  releasedHoldQuantity: number;
  totalQuantityBefore: number;
  totalQuantityAfter: number;
  affectedOrders: readonly Readonly<{
    holdId: string;
    orderId: string;
    reservationRequestId: string;
    quantity: number;
    disposition: "protected" | "released";
  }>[];
  recordedAt: string;
}>;

export const inventoryRestockDecisionOutcomes = ["restocked", "written-off"] as const;

export type InventoryRestockDecisionOutcome = (typeof inventoryRestockDecisionOutcomes)[number];

export const inventoryAdjustmentReasons = [
  "sold-offline",
  "sold-external-channel",
  "damaged",
  "lost",
  "found",
  "correction",
  "intake",
  "return-restocked",
] as const;

export type InventoryAdjustmentReason = (typeof inventoryAdjustmentReasons)[number];

/** Reasons emitted by Inventory-owned pair writers, never accepted from a
 * caller-authored adjustment command. */
export const inventoryProducerAdjustmentReasons = ["sale-consumed"] as const;

export type InventoryProducerAdjustmentReason = (typeof inventoryProducerAdjustmentReasons)[number];

export function isInventoryAdjustmentReason(value: unknown): value is InventoryAdjustmentReason {
  return inventoryAdjustmentReasons.includes(value as InventoryAdjustmentReason);
}

/** What a person or an agent may choose. An external channel sale and a restocked return are recorded by their own
 * commands, which know the sale or the order. */
export const inventoryCallerSelectableAdjustmentReasons = [
  "sold-offline",
  "damaged",
  "lost",
  "found",
  "correction",
  "intake",
] as const satisfies readonly InventoryAdjustmentReason[];

export type InventoryCallerSelectableAdjustmentReason = (typeof inventoryCallerSelectableAdjustmentReasons)[number];

export function isInventoryCallerSelectableAdjustmentReason(
  value: unknown,
): value is InventoryCallerSelectableAdjustmentReason {
  return inventoryCallerSelectableAdjustmentReasons.includes(value as InventoryCallerSelectableAdjustmentReason);
}

export type InventoryAdjustmentSourceRef = InventoryHoldSourceRef;

/** Inventory-owned evidence for when newly acquired stock actually entered the
 * seller's capital cycle. Missing legacy evidence remains explicitly unknown;
 * event recorded/import/upload time is never substituted. */
export type AcquisitionOccurrence =
  | Readonly<{
      kind: "occurred";
      occurredAt: string;
      source: "seller-supplied" | "import-supplied";
    }>
  | Readonly<{ kind: "unknown" }>;

/** A stock event's ID identifies its lot. Allocation runs are in unit order;
 * signed integer cents are strings so even large unit-cost products stay exact. */
export type InventoryReceiptFact = Readonly<{
  quantity: number;
  status: "actual" | "estimated" | "unknown";
  currencyCode: string | null;
  totalCents: string | null;
  allocation: readonly Readonly<{ quantity: number; unitCents: string }>[];
  estimate?: Readonly<{
    preset: "market-rate-v2";
    marketUnitAmount: string;
    rateBps: number;
    deductionCents: number;
  }>;
}>;

export type InventoryItemCreatedPayload = Readonly<{
  itemId: string;
  accountId: AccountId;
  catalogItemId: string;
  productId: string;
  totalQuantity: number;
  acquisitionCostAmount: string | null;
  acquisitionCostCurrencyCode?: string | null;
  acquisitionOccurrence?: AcquisitionOccurrence;
  receipt?: InventoryReceiptFact;
  /** The item this graded card was before its seller corrected its company, grade or certification number. */
  correctedFromItemId?: string;
  /** The purchase this card came from: the earlier item's receipt, and its cost entry when the card was corrected. */
  correctedFromReceipt?: Readonly<{ receiptId: string; entryId: string }>;
}>;

/** The channel sale that took units out of stock, and the Listing it sold them from. `saleId` is the sale's stream. */
export type InventoryChannelSaleSource = Readonly<{
  saleId: string;
  listingId: string;
  soldAt?: string;
}>;

export type InventoryItemAdjustedPayload = Readonly<{
  requestIdempotencyKey?: string;
  itemId: string;
  quantityDelta: number;
  reason: string;
  reasonCode?: InventoryAdjustmentReason | InventoryProducerAdjustmentReason;
  note?: string | null;
  sourceRef?: InventoryAdjustmentSourceRef;
  acquisitionOccurrence?: AcquisitionOccurrence;
  receipt?: InventoryReceiptFact;
  /** Present only when a channel sold the units and its recorder knew the Listing. */
  channelSale?: InventoryChannelSaleSource;
  /** The item this graded card became when its seller corrected its company, grade or certification number. */
  correctedToItemId?: string;
}>;

export type InventoryItemStockAuthorityClaimedPayload = Readonly<{
  itemId: InventoryItemId;
  authorityRef: string;
  operation: "hold-placement" | "stock-reduction";
  quantity: number;
}>;

export const inventoryOfflineSaleChannels = ["in-store", "card-show", "other"] as const;

export type InventoryOfflineSaleChannel = (typeof inventoryOfflineSaleChannels)[number];

export function isInventoryOfflineSaleChannel(value: unknown): value is InventoryOfflineSaleChannel {
  return inventoryOfflineSaleChannels.includes(value as InventoryOfflineSaleChannel);
}

export type InventoryItemOfflineSaleRecordedPayload = Readonly<{
  itemId: string;
  quantity: number;
  salePriceAmount: string | null;
  channel: InventoryOfflineSaleChannel;
  storageLocationId: string;
  acquisitionCostAmount: string | null;
  recordedAt: string;
}>;

export type ExternalChannelSaleKeyV1Payload = Readonly<{
  version: "v1";
  providerKey: string;
  sellerEnvironmentLineage: string;
  orderLineIdentity: string;
}>;

export type CommittedExternalChannelSalePayload = Readonly<{
  saleKey: ExternalChannelSaleKeyV1Payload;
  saleStreamId: string;
  saleEventId: string;
  accountId: string;
  inventoryItemId: string;
  storageLocationId: string;
  requestedQuantity: number;
  appliedQuantity: number;
  refusedQuantity: number;
  protectedOrderIds: readonly string[];
  collisionPolicyRef: string;
  collisionPolicyRevision: number;
  inventoryAdjustmentEventId: string | null;
  saleShortfallKey: string | null;
  committedAt: string;
}>;

export type InventoryExternalChannelSaleRecordedPayload = Readonly<{
  eventVersion: 1;
  saleKey: ExternalChannelSaleKeyV1Payload;
  commandFingerprint: string;
  accountId: string;
  inventoryItemId: string;
  storageLocationId: string;
  requestedQuantity: number;
  unitPriceAmount?: string;
  currencyCode?: string;
  soldAt?: string;
  shippingCollectedAmount?: string;
  channelFeeAmount?: string;
  connectionAuditReference?: string;
  collisionMode: "protect-orders";
  collisionPolicyRef: string;
  collisionPolicyRevision: number;
  reasonCode: "sold-external-channel";
  result: CommittedExternalChannelSalePayload;
}>;

/**
 * The channel cancelled the whole order of a sale that had taken units out of stock from a known Listing. Stock stays as
 * it is: only the seller knows whether the units are back.
 */
export type InventoryExternalChannelSaleCancelledPayload = Readonly<{
  eventVersion: 1;
  /** The stream of the recorded sale. */
  saleId: string;
  accountId: string;
  inventoryItemId: string;
  listingId: string;
  /** The `inventory.item.adjusted` event that took the units out of stock. */
  stockChange: Readonly<{ eventId: string; globalPosition: string }>;
}>;

export const inventoryChannelAllocationModes = ["shared-pool", "partitioned"] as const;

export type InventoryChannelAllocationMode = (typeof inventoryChannelAllocationModes)[number];

export type InventoryChannelStockAllocationPartitionPayload = Readonly<{
  channelConnectionId: string;
  units: number;
}>;

export type InventoryChannelStockAllocationSetPayload = Readonly<{
  eventVersion: 1;
  accountId: string;
  inventoryItemId: string;
  mode: InventoryChannelAllocationMode;
  partitions: readonly InventoryChannelStockAllocationPartitionPayload[];
  setAt: string;
}>;

export type InventoryRestockDecisionPendingPayload = Readonly<{
  decisionId: string;
  accountId: AccountId;
  orderId: string;
  itemId: string;
  quantity: number;
  source: "order-cancelled-after-dispatch" | "shipment-returned";
  sourceRef: InventoryHoldSourceRef;
  shipmentId: string | null;
  returnReason: string | null;
  pendingAt: string;
}>;

export type InventoryRestockDecisionRecordedPayload = Readonly<{
  decisionId: string;
  accountId: AccountId;
  orderId: string;
  itemId: string;
  quantity: number;
  outcome: InventoryRestockDecisionOutcome;
  reason: "return-restocked" | "written-off";
  sourceRef: InventoryHoldSourceRef;
  damageNote: string | null;
  decidedAt: string;
}>;

export type InventoryRecoveredItemDispositionPayload = Readonly<{
  recoveredItemId: string;
  returnShipmentId: string;
  remedyId: string;
  disposition:
    | "return-to-original-seller"
    | "return-to-buyer"
    | "platform-resale"
    | "liquidation"
    | "donation"
    | "destruction"
    | "carrier-claim"
    | "lost-unresolved";
  policyVersion: string;
  authorityKind: string | null;
  evidenceReferences: readonly string[];
  targetAccountId: string | null;
  storageLocationId: string | null;
  occurredAt: string;
}>;

export type InventoryRecoveredItemAuthenticityReviewRequestedPayload = Readonly<{
  recoveredItemId: string;
  returnShipmentId: string;
  remedyId: string;
  catalogItemId: string;
  productId: string;
  selectedOptions: readonly Readonly<{ dimensionId: string; optionId: string }>[];
  policyVersion: string;
  reasonCode: string;
  requestedByUserId: string;
  evidenceReferences: readonly string[];
  requestedAt: string;
}>;

export type InventoryRecoveredItemValueReportedPayload = Readonly<{
  factSchemaVersion: 1;
  recoveredItemId: string;
  returnShipmentId: string;
  remedyId: string;
  recoveryId: string;
  recoveryType: "resale-proceeds" | "liquidation-proceeds" | "carrier-claim" | "postage-refund" | "disposition-cost";
  grossAmount: string;
  costAmount: string;
  currencyCode: string;
  policyVersion: string;
  evidenceReferences: readonly string[];
  recordedAt: string;
}>;

export type InventoryEventPayloads = Readonly<{
  "inventory.item.created": InventoryItemCreatedPayload;
  "inventory.item.adjusted": InventoryItemAdjustedPayload;
  "inventory.item.stock-authority-claimed": InventoryItemStockAuthorityClaimedPayload;
  "inventory.item.offline-sale-recorded": InventoryItemOfflineSaleRecordedPayload;
  "inventory.external-channel-sale.recorded": InventoryExternalChannelSaleRecordedPayload;
  "inventory.external-channel-sale.cancelled": InventoryExternalChannelSaleCancelledPayload;
  "inventory.channel-stock-allocation.set": InventoryChannelStockAllocationSetPayload;
  "inventory.hold.placed": InventoryHoldPlacedPayload;
  "inventory.hold.released": InventoryHoldReleasedPayload;
  "inventory.hold.converted": InventoryHoldConvertedPayload;
  "inventory.hold.expired": InventoryHoldExpiredPayload;
  "inventory.hold.extended": InventoryHoldExtendedPayload;
  "inventory.hold.consumed": InventoryHoldConsumedPayload;
  "inventory.hold-collision-recorded": InventoryHoldCollisionRecordedPayload;
  "inventory.reservation.confirmed": InventoryReservationConfirmedPayload;
  "inventory.reservation.rejected": InventoryReservationRejectedPayload;
  "inventory.reservation.released": InventoryReservationReleasedPayload;
  "inventory.restock-decision.pending": InventoryRestockDecisionPendingPayload;
  "inventory.restock-decision.recorded": InventoryRestockDecisionRecordedPayload;
  "inventory.recovered-item.authenticity-review-required.v1": InventoryRecoveredItemAuthenticityReviewRequestedPayload;
  "inventory.recovered-item.sellable.v1": InventoryRecoveredItemDispositionPayload;
  "inventory.recovered-item.transferred.v1": InventoryRecoveredItemDispositionPayload;
  "inventory.recovered-item.disposed.v1": InventoryRecoveredItemDispositionPayload;
  "inventory.recovered-item.value-reported.v1": InventoryRecoveredItemValueReportedPayload;
}>;
