import type { ReturnLabelState } from "../domain/return-label";
import type { DocumentAddress, LabelFundingSource } from "./postage-contract";

/**
 * Why no return label can be bought for an order now. `not-shipped`: nothing left yet to come back.
 * `package`: its size and weight are not known. `ship-from`: where it goes back to has no full
 * address now, or is more than one place. `exists`: it has a return label. `busy`: one is being
 * bought or is not settled. `voiding`: the carrier has not answered about one.
 */
export type ReturnLabelBlock = "not-shipped" | "package" | "ship-from" | "exists" | "busy" | "voiding";

type Said = Readonly<{ reason: string; nextAction: string }>;

/** One return label of an order, as its seller can rely on it. It never holds the buyer's address. */
export type ReturnLabel = Readonly<{
  /** Names its purchase: what a check or a void of it names. */
  id: string;
  state: ReturnLabelState;
  /** What it cost, or what it may cost at most while it is not known to be bought. */
  amountCents: number;
  currency: string;
  /** When the seller confirmed it. */
  confirmedAt: string;
  /** Its own tracking number. It is shown here and never sent to a marketplace. */
  trackingNumber?: string;
  /** Left out while it is not one to use. */
  labelUrl?: string;
  /** Bought in test mode: it is not valid for shipping. */
  testLabel?: true;
  canCheck?: true;
  canVoid?: true;
  /** What the seller should know about it, in their words. */
  note?: string;
}>;

export type ChannelReturnLabels = Readonly<{
  recordId: string;
  externalOrderReference: string;
  providerKey: string;
  /** Oldest first. One that bought nothing is not among them. */
  labels: readonly ReturnLabel[];
  /** Where a return goes: the storage location the order shipped from, at its address now. */
  to: DocumentAddress | null;
  /** Another return label can be reviewed now. */
  canReview: boolean;
  blocked?: Said & Readonly<{ code: ReturnLabelBlock }>;
  /** After a purchase or a check that ended without a label: why, and what to do. */
  notBought?: Said;
}>;

/** What one return label would be, before anything is bought. */
export type ReturnLabelReview = Readonly<{
  recordId: string;
  externalOrderReference: string;
  providerKey: string;
  /** Names exactly what was reviewed. The confirmation sends it back with the price and the address. */
  digest: string;
  from: DocumentAddress;
  to: DocumentAddress;
  service: string;
  weightOunces: number;
  amountCents: number;
  currency: string;
  funding: Readonly<{
    kind: LabelFundingSource["kind"];
    availableCents?: number;
    balanceAfterCents?: number;
    shortfallCents?: number;
  }>;
  canBuy: boolean;
  blocker?: Said & Readonly<{ code: "test-only" | "funding-unavailable" | "funding-insufficient" }>;
  /** What the seller should know before they confirm. */
  notes: readonly string[];
}>;

export type ShippedChannelOrder = Readonly<{
  recordId: string;
  externalOrderReference: string;
  providerKey: string;
}>;
