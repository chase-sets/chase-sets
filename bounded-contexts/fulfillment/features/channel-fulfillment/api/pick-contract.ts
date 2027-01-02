import type { ChannelOrderFulfillmentAcceptedPayload } from "@chase-sets/event-core/public-event-payloads";

/** An order as its channel names it. */
type ChannelOrder = Pick<
  ChannelOrderFulfillmentAcceptedPayload,
  "connectionId" | "externalOrderReference" | "providerKey"
>;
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
/** The card a line names, in words a seller or buyer knows. Null when it is not known. */
export type CardDetails = Readonly<{
  itemTitle: string;
  setName: string | null;
  /** Its collector number in the set, such as "13/75". */
  number: string | null;
  condition: string | null;
  printing: string | null;
  language: string | null;
}>;
/** A null printing or language is not confirmed yet. Blank text means the item has no such detail. */
export type PickDetails = Readonly<{
  condition: string;
  printing: string | null;
  language: string | null;
  setName?: string | null;
  number?: string | null;
  imageUrl?: string | null;
  evidenceVersion?: string | null;
}>;
export type PickVariant = PickProduct & PickDetails;

export type ChannelPickPorts = Readonly<{
  channelPickReadyResolver: (sellerAccountId: string) => Promise<readonly ChannelOrder[]>;
  channelPickSaleResolver: (
    sellerAccountId: string,
    lines: readonly SaleLine[],
  ) => Promise<readonly ({ sku: string; refusedQuantity: number } | null)[]>;
  /** The SKU each accepted line sold, in any state of its order. Null when the line does not prove it. */
  channelSoldSkuResolver: (sellerAccountId: string, lines: readonly SaleLine[]) => readonly (string | null)[];
  channelPickProductResolver: (
    sellerAccountId: string,
    products: readonly PickProduct[],
  ) => Promise<readonly PickVariant[]>;
  /** Each item's set and number, for a sold line whose SKU no longer names its exact product. */
  channelItemSetResolver: (
    catalogItemIds: readonly string[],
  ) => Promise<readonly (Readonly<{ catalogItemId: string }> & Pick<CardDetails, "setName" | "number">)[]>;
  /** Orders that cannot be prepared here until the seller does something about them. */
  channelPickHeldResolver?: (
    sellerAccountId: string,
  ) => Promise<readonly Readonly<{ externalOrderReference: string; reason: HeldPickReason }>[]>;
  /** Every order its channel still shows as not shipped, whether or not it can be prepared here. */
  channelUnshippedOrderResolver: (sellerAccountId: string) => Promise<readonly ChannelOrder[]>;
}>;
export type HeldPickReason = "cancel-requested" | "check-sale" | "on-ebay" | "which-card";

/** Within each location: by set and number, or by card name. */
export const pickSorts = ["set", "name"] as const;
export type PickSort = (typeof pickSorts)[number];

export type PickCount = Readonly<{ rowId: string; pickedQuantity: number; shortageQuantity: number }>;
// Counts name only the rows the picker changed. Rows they leave out keep their saved counts.
// Without a sort, the list keeps the one this person last chose.
export type PickSelection = Readonly<{
  recordIds: readonly string[];
  counts?: readonly PickCount[];
  sort?: PickSort;
}>;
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
  Omit<PickDetails, "evidenceVersion" | "setName" | "number"> &
  Pick<CardDetails, "setName" | "number"> &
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
  sort: PickSort;
  remainingQuantity: number;
  rows: readonly ChannelPickRow[];
  quantity: number;
  pickedQuantity: number;
  shortageQuantity: number;
  readyToPack: boolean;
}>;
