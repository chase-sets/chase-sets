import type { BoughtPostageLabel, PostageLabelProvider } from "@chase-sets/postage-labels";
import type { ChannelPostageService, NotBoughtReason, PackageState } from "../domain/postage";

/** One package's funding, keyed by the purchase operation that spends it. */
export type LabelFundingHold = Readonly<{
  sellerAccountId: string;
  operationId: string;
  recordId: string;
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
 * `release` returns it after a purchase proven not to have happened. Each is keyed by the
 * operation, so repeating one never charges or refunds twice.
 */
export type ChannelLabelFunding = Readonly<{
  source(sellerAccountId: string): Promise<LabelFundingSource>;
  reserve(hold: LabelFundingHold): Promise<"held" | "insufficient" | "unavailable">;
  settle(hold: LabelFundingHold, label: BoughtPostageLabel): Promise<void>;
  release(hold: LabelFundingHold): Promise<void>;
}>;

/**
 * Until seller-wallet funding is bound, only a test-mode provider may buy: its labels cost
 * nothing. A live provider is refused before any hold or purchase, so no money is spent.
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
  };
}

export type PostageSelection = Readonly<{ recordIds: readonly string[] }>;
export type PostageConfirmation = PostageSelection & Readonly<{ attempt: string; digest: string }>;

export type PostagePackageView = Readonly<{
  recordId: string;
  externalOrderReference: string;
  mailpiece: "letter" | "parcel";
  service: ChannelPostageService;
  amountCents: number;
  currency: string;
  /** Why this package is not a letter, and what it requires, as the seller reads it. */
  notes: readonly string[];
}>;

export type PostageExclusion = Readonly<{
  recordId: string;
  externalOrderReference: string;
  code: "labeled" | "busy" | "package" | "ship-from" | "insurance" | "rate";
  reason: string;
  nextAction: string;
}>;

export type PostageFunding = Readonly<{
  kind: LabelFundingSource["kind"];
  availableCents?: number;
  balanceAfterCents?: number;
  /** How many packages, in order, the balance covers when it does not cover them all. */
  coversCount?: number;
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
  blocker?: Readonly<{ code: "test-only" | "funding-unavailable" | "nothing"; reason: string; nextAction: string }>;
}>;

export type PostageBatchPackage = PostagePackageView &
  Readonly<{
    state: PackageState;
    reason?: NotBoughtReason;
    message?: string;
    nextAction?: string;
    trackingIdentifier?: string;
    labelUrl?: string;
    paidCents?: number;
  }>;

export type PostageBatch = Readonly<{
  batch: string;
  attempt: string;
  digest: string;
  recordIds: readonly string[];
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
}>;

/** A recent batch the seller has not finished: labels still to buy, or purchases being checked. */
export type UnfinishedPostageBatch = Readonly<{
  attempt: string;
  packageCount: number;
  boughtCount: number;
  checkingCount: number;
  /** Its orders' references, in batch order. */
  orders: readonly string[];
}>;

export type PostageNotice = Readonly<{
  code: "funding-insufficient" | "rate-changed" | "checking";
  message: string;
  nextAction?: string;
}>;
