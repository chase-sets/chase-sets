import { ChannelDriftError } from "./contracts";

/** How many differences one page shows and one answer may settle. */
export const LISTING_DIFFERENCES_PAGE_SIZE = 50;

export type ListingDifferenceIdentity = Readonly<{
  channelListingId: string;
  decisionRevision: number;
  observedFingerprint: string;
  expectedMaterialFingerprint: string;
}>;

/** The values compared for one listing, as a reconciliation run stored them. */
export type ComparedValues = Readonly<{
  observed: Readonly<{ amountMinor: number; currency: string; quantity: number }>;
  expected: Readonly<{ amountMinor: number; currency: string; quantity: number }>;
}>;

export function listingDifferenceKey(identity: ListingDifferenceIdentity): string {
  return [
    identity.decisionRevision,
    identity.observedFingerprint,
    identity.expectedMaterialFingerprint,
    identity.channelListingId,
  ].join(".");
}

export function parseListingDifferenceKey(key: unknown): ListingDifferenceIdentity {
  const match =
    typeof key === "string" ? /^(0|[1-9]\d{0,14})\.([a-f0-9]{64})\.([a-f0-9]{64})\.(\S{1,512})$/.exec(key) : null;
  if (!match) throw new ChannelDriftError("invalid-command");
  return {
    decisionRevision: Number(match[1]),
    observedFingerprint: match[2]!,
    expectedMaterialFingerprint: match[3]!,
    channelListingId: match[4]!,
  };
}
