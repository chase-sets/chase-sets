import type { ChannelOrderFulfillmentAcceptedPayload } from "@chase-sets/event-core/public-event-payloads";

type SaleLine = Pick<ChannelOrderFulfillmentAcceptedPayload, "connectionId" | "externalOrderReference"> &
  Pick<
    ChannelOrderFulfillmentAcceptedPayload["lines"][number],
    "saleKey" | "inventoryItemId" | "storageLocationId" | "quantity"
  >;
export type PickProduct = Readonly<{ providerKey: string; sku: string; catalogItemId: string; productId: string }>;
/** What a row picks: a Product, or a card known only by what its channel listing says. */
export type PickedCard =
  | (PickProduct & Readonly<{ unlinked?: undefined }>)
  | Readonly<{ providerKey: string; sku: string; catalogItemId: null; productId: null; unlinked: true }>;
/** A null printing or language is not confirmed yet. Blank text means the item has no such detail. */
export type PickDetails = Readonly<{
  condition: string;
  printing: string | null;
  language: string | null;
  imageUrl?: string | null;
  evidenceVersion?: string | null;
}>;
export type PickVariant = PickProduct & PickDetails;

export type ChannelPickPorts = Readonly<{
  channelPickReadyResolver: (
    sellerAccountId: string,
  ) => Promise<
    readonly Pick<ChannelOrderFulfillmentAcceptedPayload, "connectionId" | "externalOrderReference" | "providerKey">[]
  >;
  channelPickSaleResolver: (
    sellerAccountId: string,
    lines: readonly SaleLine[],
  ) => Promise<readonly ({ sku: string; refusedQuantity: number } | null)[]>;
  channelPickProductResolver: (
    sellerAccountId: string,
    products: readonly PickProduct[],
  ) => Promise<readonly PickVariant[]>;
  /** Orders that cannot be prepared here until the seller does something about them. */
  channelPickHeldResolver?: (
    sellerAccountId: string,
  ) => Promise<readonly Readonly<{ externalOrderReference: string; reason: HeldPickReason }>[]>;
}>;
export type HeldPickReason = "cancel-requested" | "check-sale" | "on-ebay";

export type PickCount = Readonly<{ rowId: string; pickedQuantity: number; shortageQuantity: number }>;
// Counts name only the rows the picker changed. Rows they leave out keep their saved counts.
export type PickSelection = Readonly<{ recordIds: readonly string[]; counts?: readonly PickCount[] }>;
export type PickBlock = Readonly<{
  contactSupport?: boolean;
  externalOrderReference: string;
  itemTitle?: string;
  reason: string;
  nextAction: string;
}>;
export type ReadyPickOrder = Readonly<{
  recordId: string;
  providerKey: string;
  connectionId: string;
  externalOrderReference: string;
  orderedAt: string;
  packageId: string;
  packageNumber: number;
  quantity: number;
}>;
export type PickAllocation = ReadyPickOrder &
  Readonly<{
    inventoryItemId: string | null;
    refusedQuantity: number;
  }>;
export type ChannelPickRow = PickedCard &
  Omit<PickDetails, "evidenceVersion"> &
  PickCount &
  Readonly<{
    storageLocationId: string;
    locationCode: string;
    bin: string;
    itemTitle: string;
    quantity: number;
    refusedQuantity: number;
    orderReferences: readonly string[];
    shortage: Readonly<{ reason: string; nextAction: string }> | null;
    blocker: Readonly<{ reason: string; nextAction: string }> | null;
    allocations: readonly PickAllocation[];
  }>;
export type ChannelPickList = Readonly<{
  status: "ready" | "picking" | "short" | "picked" | "blocked";
  blockedCount: number;
  nextAction: string;
  orderCount: number;
  packageCount: number;
  rowCount: number;
  remainingQuantity: number;
  rows: readonly ChannelPickRow[];
  quantity: number;
  pickedQuantity: number;
  shortageQuantity: number;
  readyToPack: boolean;
}>;
