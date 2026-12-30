import type { ChannelFulfillmentRecordSnapshot } from "@chase-sets/event-core/public-event-payloads";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { BoughtPostageLabel, PostageLabelProvider, PostageProviderMode } from "@chase-sets/postage-labels";
import type {
  AnotherLabelReason,
  ChannelPostageService,
  LabelVoid,
  NotBoughtReason,
  PackageState,
} from "../domain/postage";
import type { ChannelShippingPreferences } from "../domain/shipping-preferences";
import type { LabelSheetSize } from "./label-sheets";
import type { CardDetails } from "./pick-contract";

/** One package's funding, keyed by the purchase operation that spends it. */
export type LabelFundingHold = Readonly<{
  /** The request buying the label: the money it moves is recorded in its tenant, under its actor. */
  context: EventStoreContext;
  sellerAccountId: string;
  operationId: string;
  recordId: string;
  /** Every order the package holds, as the channel names it, so the charge says what it was for. */
  orderReferences: readonly string[];
  amountCents: number;
  currency: string;
}>;

export type LabelFundingSource =
  | Readonly<{ kind: "test" }>
  | Readonly<{ kind: "wallet"; availableCents: number; currency: string }>
  | Readonly<{ kind: "unavailable" }>;

/**
 * Pays for channel labels. A purchase reserves the full price before the provider is asked, so a
 * label is never bought unpaid. `settle` turns the hold into the charge for the bought label and
 * `release` returns it after a purchase proven not to have happened. `refund` returns a charge
 * once the carrier refunded the label. Each is keyed by the purchase's operation, so repeating one
 * never charges or refunds twice. A bought label is charged even when its hold ended first, and
 * `settle` then answers `unheld`, to the request that made that charge and to any that repeats it.
 */
export type ChannelLabelFunding = Readonly<{
  source(sellerAccountId: string): Promise<LabelFundingSource>;
  reserve(hold: LabelFundingHold): Promise<"held" | "insufficient" | "unavailable">;
  settle(hold: LabelFundingHold, label: BoughtPostageLabel): Promise<void | "unheld">;
  release(hold: LabelFundingHold): Promise<void>;
  refund(
    label: Pick<LabelFundingHold, "context" | "sellerAccountId" | "operationId" | "orderReferences">,
  ): Promise<void>;
}>;

/**
 * A test-mode provider's labels cost nothing, so they never draw on a seller's wallet. Without a
 * wallet a live provider is refused before any hold or purchase, so no money is spent.
 */
export function createTestModeLabelFunding(
  provider: Pick<PostageLabelProvider, "providerMode"> | undefined,
): ChannelLabelFunding {
  const test = provider?.providerMode === "test";
  return {
    source: async () => (test ? { kind: "test" } : { kind: "unavailable" }),
    reserve: async () => (test ? "held" : "unavailable"),
    settle: async () => {},
    release: async () => {},
    refund: async () => {
      // A live label's money is only ever returned by the wallet that paid for it.
      if (!test) throw new Error("channel_label_refund_unavailable");
    },
  };
}

/**
 * The most orders one review or confirmation takes: a seller's whole day of ready orders. Each
 * package is quoted, held and bought on its own, the confirmation is recorded in parts of the event
 * store's payload limit, and labels print in sheets of a hundred packages, so this bounds the work
 * one batch asks of the provider and the size of what the page sends and shows.
 */
export const maxPostageOrders = 500;

/** The selected orders, and those the seller chose to ship on their own rather than combined. */
export type PostageSelection = Readonly<{
  recordIds: readonly string[];
  separate?: readonly string[];
  /** What the seller's scale read for a package, in ounces, by the package's first order. */
  weights?: Readonly<Record<string, number>>;
  /**
   * One more label for the one order selected, which already has a label: in place of it
   * (`replacement`) or for a box more (`second-box`). It is a new purchase the seller confirms on
   * its own, never a retry of the first.
   */
  another?: Readonly<{ reason: AnotherLabelReason }>;
  /**
   * The service the seller chose for a package, by the package's first order. One the package cannot
   * be sent with is not used: the review shows what it ships with instead.
   */
  services?: Readonly<Record<string, ChannelPostageService>>;
}>;

/**
 * Why another label cannot be bought for an order now: it has no label (`none`), a purchase for it
 * is not settled (`busy`), the carrier has not answered a void (`voiding`), its label is shared
 * with other orders (`shared`), it has several labels so a replacement would not say which one it
 * replaces (`several`), or it is already marked shipped (`shipped`). `ebay-second-box`: a second
 * box for an eBay order, whose tracking number would take the place of the first box's on eBay.
 */
export type AnotherLabelBlock = "none" | "busy" | "voiding" | "shared" | "several" | "shipped" | "ebay-second-box";
export type PostageConfirmation = PostageSelection & Readonly<{ attempt: string; digest: string }>;

export type PostageOrderRef = Readonly<{
  recordId: string;
  externalOrderReference: string;
  /** In a review: the order ships to the address the seller corrected, not the marketplace's. */
  addressCorrected?: true;
  /** In a review: the seller can correct where this order ships before its label is bought. */
  canCorrectAddress?: true;
}>;

type ShipTo = NonNullable<ChannelFulfillmentRecordSnapshot["shipTo"]>;
export type ChannelAddressPort = Readonly<{
  /**
   * Where these orders ship, read from the channel that keeps their buyers' addresses, in the order
   * asked. Null when the channel says an order is no longer ready to ship. Rejects when the channel
   * cannot be read right now.
   */
  channelShipToResolver: (
    sellerAccountId: string,
    orders: readonly Pick<ChannelFulfillmentRecordSnapshot, "connectionId" | "externalOrderReference">[],
  ) => Promise<readonly (ShipTo | null)[]>;
  /**
   * The address Chase Sets keeps for one order, and when its read was received: the address is
   * deleted 90 days after that, and a correction of it is kept no longer. Null when no address is
   * kept here for the order. Rejects when it cannot be read right now.
   */
  channelKeptShipToResolver: (
    sellerAccountId: string,
    order: Pick<ChannelFulfillmentRecordSnapshot, "connectionId" | "externalOrderReference">,
  ) => Promise<Readonly<{ shipTo: ShipTo; receivedAt: string }> | null>;
}>;

export type PostagePackageView = Readonly<{
  /** The package's first order, which names its purchase. */
  recordId: string;
  externalOrderReference: string;
  /** Every order the package holds, in selection order; more than one when combined. */
  orders: readonly PostageOrderRef[];
  combined: boolean;
  mailpiece: "letter" | "parcel";
  service: ChannelPostageService;
  amountCents: number;
  currency: string;
  /** Why this package is not a letter, and what it requires, as the seller reads it. */
  notes: readonly string[];
  /** The label stock it prints on: 4x6 for a parcel, 7x3 for a letter. */
  labelSize: LabelSheetSize;
  /**
   * What the package weighs, in ounces: what the seller's scale read when `weighed`, else what its
   * contents and packing weigh. Absent only for batches confirmed before weights were kept.
   */
  weightOunces?: number;
  weighed: boolean;
  /**
   * The package it ships as, when that is not the package its first order names: another label
   * for an order is a package of its own.
   */
  packageId?: string;
  /** The seller chose this service for the package themselves. */
  chosen?: true;
  /** In a review: the services this package's size, value and shipping choice allow. */
  serviceChoices?: readonly ChannelPostageService[];
  /** In a review: the service it ships with when the seller chooses none. */
  plannedService?: ChannelPostageService;
}>;

export type PostageExclusion = Readonly<{
  recordId: string;
  externalOrderReference: string;
  code:
    | "labeled"
    | "busy"
    | "package"
    | "ship-from"
    | "insurance"
    | "rate"
    | "address"
    /** The marketplace's address changed after the seller corrected it: the seller chooses which to use. */
    | "address-changed"
    /** The seller's corrected address was deleted when its time ran out: the seller chooses again. */
    | "address-expired"
    | "on-hold"
    | "channel-label";
  reason: string;
  nextAction: string;
  /** The seller can open this order's address and correct it, or choose which address to use. */
  canCorrectAddress?: true;
}>;

export type PostageFunding = Readonly<{
  kind: LabelFundingSource["kind"];
  availableCents?: number;
  balanceAfterCents?: number;
  /** How many packages, in order, the balance covers when it does not cover them all. */
  coversCount?: number;
  /** What those packages cost together. */
  coversCents?: number;
  /** What to add to the wallet to buy every package: the total less the balance. */
  shortfallCents?: number;
}>;

export type PostagePreview = Readonly<{
  attempt: string;
  digest: string;
  recordIds: readonly string[];
  packages: readonly PostagePackageView[];
  excluded: readonly PostageExclusion[];
  packageCount: number;
  totalCents: number;
  currency: string;
  byService: readonly Readonly<{ service: ChannelPostageService; count: number; totalCents: number }>[];
  funding: PostageFunding;
  canBuy: boolean;
  blocker?: Readonly<{
    code: "test-only" | "funding-unavailable" | "nothing" | "another-unavailable";
    reason: string;
    nextAction: string;
  }>;
  /**
   * Present when this reviews another label for an order that has one: why, how many labels the
   * order has now, and what the seller should know before they confirm, in their words: that it is
   * a new purchase, what the marketplace is sent for it and how often the buyer hears.
   */
  another?: Readonly<{ reason: AnotherLabelReason; labelCount: number; notes: readonly string[] }>;
  /** How many packages hold more than one order, and how many orders they hold together. */
  combinedPackageCount: number;
  combinedOrderCount: number;
  /**
   * The selected orders the seller chose to ship on their own; every order that would have shared a
   * package with one of them ships on its own too. Send them back with the confirmation.
   */
  separate: readonly string[];
  /**
   * Present while the review is still getting rates: how many of its packages have one. Each review
   * request quotes for a bounded time and keeps what it got, so sending the review again with its
   * `attempt` continues it. Until every package has a rate there are no packages, no digest to
   * confirm and nothing to buy.
   */
  quoting?: Readonly<{ quotedCount: number; packageCount: number }>;
  /** The seller's own shipping preferences these packages were planned with, when they saved any. */
  preferences?: ChannelShippingPreferences;
}>;

export type PostageBatchPackage = PostagePackageView &
  Readonly<{
    state: PackageState;
    reason?: NotBoughtReason;
    /** Only once the seller asked for its label to be voided. */
    void?: LabelVoid;
    /** A later label was bought in its place and still stands: this one does not ship. */
    replaced?: true;
    /**
     * A purchase that replaces this label is not settled: nobody knows yet whether it bought. This
     * one does not ship until it is.
     */
    replacing?: true;
    /** With `replacing`: that purchase was confirmed and never started, so nothing was bought. */
    replacementUnstarted?: true;
    /** The attempt of the batch that replaces it or is replacing it, for the seller to open. */
    replacedBy?: string;
    message?: string;
    nextAction?: string;
    trackingIdentifier?: string;
    publicTrackingUrl?: string | null;
    carrierName?: string;
    labelUrl?: string;
    /** Durable provider label identity and mode; surfaced for package lifecycle commands. */
    labelReference?: string;
    providerMode?: "test" | "production";
    paidCents?: number;
  }>;

export type PostageBatch = Readonly<{
  batch: string;
  attempt: string;
  digest: string;
  recordIds: readonly string[];
  separate: readonly string[];
  packageCount: number;
  totalCents: number;
  currency: string;
  boughtCount: number;
  paidCents: number;
  waitingCount: number;
  buyingCount: number;
  checkingCount: number;
  notBoughtCount: number;
  done: boolean;
  packages: readonly PostageBatchPackage[];
  /** One line per kind of problem, in the seller's words. */
  notices: readonly PostageNotice[];
  /**
   * The batch is another label for an order that had one, and why it was bought. `unstarted`: it
   * was confirmed and its purchase never started, so nothing was bought. While `current` the seller
   * can still buy it by sending the same confirmation again; once `expired` it is never bought.
   */
  another?: Readonly<{ reason: AnotherLabelReason; unstarted?: "current" | "expired" }>;
  /** The seller's own shipping preferences when they confirmed it. A later change never alters it. */
  preferences?: ChannelShippingPreferences;
}>;

/** A recent batch the seller has not finished: labels still to buy, or purchases being checked. */
export type UnfinishedPostageBatch = Readonly<{
  attempt: string;
  packageCount: number;
  boughtCount: number;
  checkingCount: number;
  /** Bought packages, from the last two weeks, that are not marked shipped. */
  toShipCount: number;
  /** Its orders' references, in batch order. */
  orders: readonly string[];
}>;

export type DocumentAddress = Readonly<{
  name: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
}>;

/** Why an order's ship-to address cannot be corrected here now. */
export type ShipToBlock = "labeled" | "busy" | "on-hold" | "channel-address" | "channel-label";

/**
 * Where one ready order ships, for the seller to check or correct before its label is bought. The
 * marketplace's address is never changed: a correction is kept beside it.
 */
export type ChannelShipToView = Readonly<{
  recordId: string;
  externalOrderReference: string;
  providerKey: string;
  /**
   * `marketplace`: its label is bought to the marketplace's address. `corrected`: to the seller's
   * correction. `marketplace-changed`: the marketplace's address changed after the seller corrected
   * it, so no label is bought until the seller chooses one of the two. `correction-expired`: the
   * seller's correction was deleted when its time ran out, so no label is bought until the seller
   * enters it again or chooses the marketplace's address.
   */
  state: "marketplace" | "corrected" | "marketplace-changed" | "correction-expired";
  /**
   * The marketplace's address as it is now, without a phone number. Null when the marketplace says
   * the order is not ready to ship, or when its channel keeps the address and none is read here.
   */
  marketplace: DocumentAddress | null;
  /** The seller's correction, who made it and when. Left out when the marketplace gives no address now. */
  correction?: Readonly<{ shipTo: DocumentAddress; correctedAt: string; correctedByUserId: string }>;
  /** What the next change must name: 0 when the order has no correction on record. */
  revision: number;
  /**
   * Names the marketplace address shown, as a digest and never the address. The next change sends
   * it back, so a choice is only ever saved against the address the seller was looking at. Null
   * when no marketplace address is shown.
   */
  basis: string | null;
  canCorrect: boolean;
  blocked?: Readonly<{ code: ShipToBlock; reason: string; nextAction: string }>;
}>;

/** A seller's change to where one order ships. `attempt` names it: sent again, it changes nothing more. */
export type ShipToChange = Readonly<{
  recordId: string;
  attempt: string;
  revision: number;
  /** The `basis` of the page the seller chose from: the marketplace address they were shown. */
  basis: string;
  /** The corrected address, or null to go back to the marketplace's. */
  shipTo: Readonly<{
    name: string;
    line1: string;
    line2?: string;
    city: string;
    state: string;
    postalCode: string;
    country: "US";
  }> | null;
}>;

/** How marking a shipped order on its channel stands. */
export type SlipOrderChannel = Readonly<{
  recordId: string;
  providerKey: string;
  /**
   * `refused` can be tried again, and `reconnect` once the seller reconnects the channel. Nobody saw
   * how `check` ended. The seller marks a `manual` order shipped on the channel.
   */
  state: "sending" | "sent" | "refused" | "reconnect" | "check" | "manual";
}>;

/** One package's slip: where it goes and, for each order it holds, that order's lines. No prices, locations or SKUs. */
export type PackageSlip = Readonly<{
  /** The package's place in the batch, from 1. Labels and slips print in this order. */
  number: number;
  /** Null when the channel keeps the address and did not give it now. The label shows it. */
  shipTo: DocumentAddress | null;
  /** The address its label was bought with. Null when that is not known or not complete. */
  shipFrom: DocumentAddress | null;
  /**
   * Why `shipFrom` is null. `not-set`: its storage location has no full name and address now.
   * `changed`: the location has one, but the label's cannot be told, as when it changed since.
   * `unread`: the storage locations could not be read just now.
   */
  shipFromMissing?: "not-set" | "changed" | "unread";
  orders: readonly Readonly<{
    externalOrderReference: string;
    lines: readonly (CardDetails & Readonly<{ quantity: number }>)[];
    /** Only once the package shipped. */
    channel?: SlipOrderChannel;
    /** The order's record, once it can have a return label: that page says whether it can now. */
    returnRecordId?: string;
  }>[];
  state: PackageState;
  labelUrl?: string;
  /** The label was bought in test mode: it is not valid for shipping. */
  testLabel?: true;
  labelSize: LabelSheetSize;
  /** The package's first order, which names its purchase: what a void or a check of it names. */
  recordId: string;
  /** The durable package identity and lifecycle version for seller packing actions. */
  packageId?: string;
  packageVersion?: number;
  packingState?: "awaiting-packing" | "packing" | "packed";
  shipped?: boolean;
  /** It has a real label and is not marked shipped yet. */
  canShip?: true;
  /** It is another label for its order, and why it was bought. */
  another?: AnotherLabelReason;
  /** A later label was bought in its place and still stands, so this one cannot be marked shipped. */
  replaced?: true;
  /** A purchase that replaces this label is not settled, so this one cannot be marked shipped yet. */
  replacing?: true;
  /** With `replacing`: that purchase was confirmed and never started, so nothing was bought. */
  replacementUnstarted?: true;
  /** The attempt of the batch that replaces it or is replacing it, for the seller to open. */
  replacedBy?: string;
  /**
   * It is a label for a box more of its order, bought without knowing which cards are in that box:
   * its slip lists none, and it was bought with no insurance.
   */
  contentsNotListed?: true;
  /**
   * Another label can be asked for from here: its label stands, for one order not marked shipped.
   * The review of that label says whether it can be bought.
   */
  canBuyAnother?: true;
  /** Why another label can be asked for: an eBay order is not offered a second box. */
  anotherReasons?: readonly AnotherLabelReason[];
  /** Its label can be given up: it is not marked shipped, and no void of it is under way. */
  canVoid?: true;
  /** Giving it up does not return its postage, so the void has to say `withoutRefund`. */
  voidWithoutRefund?: true;
  void?: LabelVoid;
  /** What the seller should know about its voided label, and what to do. */
  voidNote?: string;
  trackingNumber?: string;
}>;

/**
 * A printable sheet is split by paper stock and provider mode, and by each hundred packages of the
 * batch, in package order.
 */
export type LabelSheetSummary = Readonly<{
  size: LabelSheetSize;
  mode: PostageProviderMode;
  count: number;
  testCount: number;
  /** Which hundred packages of the batch it covers, from 1; send it to read this sheet. */
  part: number;
  /** The package numbers of its first and last label. */
  firstPackage: number;
  lastPackage: number;
}>;

/**
 * A confirmed batch's documents in package order: a slip for every package whose orders can still
 * be read, and its bought labels, one per package, never bought again to print again.
 */
export type PostageDocuments = Readonly<{
  attempt: string;
  /** Packages in the batch, including any with no slip here. Slips are numbered out of this. */
  packageCount: number;
  /** Returned packages with a real label, ready to ship. Test labels never count. */
  labelCount: number;
  /** Returned packages whose label was bought in test mode and is not valid for shipping. */
  testLabelCount: number;
  /** Every package of the batch is here with a real label. */
  labelsReady: boolean;
  /** Packages whose orders can no longer be read, so they have no slip here. */
  omittedCount: number;
  /** Some card details could not be read just now, so the slips may show only titles and quantities. */
  cardDetailsIncomplete?: true;
  /** Shipped orders here whose channel still needs the seller to mark them shipped. */
  toMarkShippedCount: number;
  packages: readonly PackageSlip[];
  /** The bought labels as one PDF per size and provider mode, in package order; empty groups are left out. */
  sheets: readonly LabelSheetSummary[];
}>;

export type PostageNotice = Readonly<{
  code: "funding-insufficient" | "rate-changed" | "checking" | "drop-refused";
  message: string;
  nextAction?: string;
  /** For funding: what the packages the wallet did not cover cost together. */
  amountCents?: number;
}>;
