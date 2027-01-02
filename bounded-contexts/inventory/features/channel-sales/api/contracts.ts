import type {
  CommittedExternalChannelSalePayload,
  ExternalChannelSaleKeyV1Payload,
} from "@chase-sets/event-core/public-event-payloads";

export type ExternalChannelSaleKeyV1 = ExternalChannelSaleKeyV1Payload;

export type RecordExternalChannelSaleCommand = Readonly<{
  accountId: string;
  inventoryItemId: string;
  storageLocationId: string;
  saleKey: ExternalChannelSaleKeyV1;
  requestedQuantity: number;
  unitPriceAmount?: string;
  shippingCollectedAmount?: string;
  channelFeeAmount?: string;
  currencyCode?: string;
  soldAt?: string;
  connectionAuditReference?: string;
  /**
   * The Listing the channel sold it from, for the stock change to name. It is no part of what identifies the sale,
   * so a retry that names another Listing, or none, is the same sale.
   */
  listingId?: string;
}>;

export type ExternalChannelSaleConflictField =
  | "accountId"
  | "inventoryItemId"
  | "storageLocationId"
  | "requestedQuantity"
  | "unitPriceAmount"
  | "shippingCollectedAmount"
  | "channelFeeAmount"
  | "currencyCode"
  | "soldAt"
  | "collisionPolicyRef"
  | "collisionPolicyRevision"
  | "reasonCode";

export type CommittedExternalChannelSale = CommittedExternalChannelSalePayload;

export type RecordExternalChannelSaleResult = Readonly<{
  status: "committed";
  sale: CommittedExternalChannelSale;
}>;

export type RecordExternalChannelSaleConflict = Readonly<{
  code: "external-channel-sale-conflict";
  saleKey: ExternalChannelSaleKeyV1;
  saleStreamId: string;
  existingFingerprint: string;
  incomingFingerprint: string;
  differingFields: readonly ExternalChannelSaleConflictField[];
}>;

export type ExternalChannelSaleHistoryFailureReason =
  | "empty-existing-stream"
  | "unknown-event"
  | "unsupported-event-version"
  | "duplicate-terminal"
  | "wrong-order-or-version"
  | "trailing-event"
  | "key-stream-mismatch"
  | "target-or-profile-mismatch"
  | "malformed-result"
  | "quantity-law-failure"
  | "stored-fingerprint-mismatch";

export type ExternalChannelSaleHistoryFailure = Readonly<{
  code: "external-channel-sale-history-invalid";
  saleStreamId: string;
  reason: ExternalChannelSaleHistoryFailureReason;
  eventIndex: number | null;
}>;

export type RecordExternalChannelSaleOutcome =
  | RecordExternalChannelSaleResult
  | RecordExternalChannelSaleConflict
  | ExternalChannelSaleHistoryFailure;

export type RecordExternalChannelSale = (
  command: RecordExternalChannelSaleCommand,
) => Promise<RecordExternalChannelSaleOutcome>;

export type CancelExternalChannelSaleCommand = Pick<RecordExternalChannelSaleCommand, "accountId" | "saleKey">;

/** Safe to repeat, and to call for a sale Inventory never recorded. */
export type CancelExternalChannelSale = (command: CancelExternalChannelSaleCommand) => Promise<void>;

/**
 * Whoever asks for one order line must do so one call at a time, across retries and workers, its answer and its
 * cancellation included: a hold placed after either would never end.
 */
export type InventoryChannelSaleHolds = Readonly<{
  /**
   * Holds what is free of the item, or of the item its card became when its details were corrected, at most
   * `quantity`. Safe to repeat: an ended hold stays ended. `release` takes the same item id.
   */
  hold: (
    command: Readonly<{ accountId: string; saleKey: ExternalChannelSaleKeyV1; itemId: string; quantity: number }>,
  ) => Promise<HoldForChannelSaleResult>;
  /** Ends the holds the line still has on these items. Safe to repeat, and to call for items it never held. */
  release: (
    command: Readonly<{
      accountId: string;
      saleKey: ExternalChannelSaleKeyV1;
      itemIds: readonly string[];
      because: "another-item-sold" | "order-cancelled";
    }>,
  ) => Promise<void>;
}>;

export type HoldForChannelSaleResult = Readonly<{
  status: "active" | "nothing-free" | "recorded" | "ended";
  heldQuantity: number;
}>;
