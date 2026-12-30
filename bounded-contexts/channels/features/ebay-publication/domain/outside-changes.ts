import { createHash } from "node:crypto";
import type { ChannelPublicationPrice } from "../../publication-port/domain/contracts";
import { ebayVariation } from "../../ebay-connection/domain/sku";
import type { EbayListingNow } from "../api/provider";
import { ebayQuantityToShow, type weighEbaySales } from "./stock";

const minute = 60_000;
/**
 * How often managed listings are compared with eBay. Each look is one read of one listing, so a seller with 1,000
 * listings uses about 4,000 reads a day.
 */
export const ebayListingLooks = {
  everyMs: 360 * minute,
  /** Something found is looked at again before anyone is told, and so is a listing that was just being changed. */
  againMs: 15 * minute,
  /** eBay asked for fewer calls. */
  limitedMs: 60 * minute,
  /** Listings of one seller in one pass, and how many are read side by side. */
  perPass: 50,
  parallel: 5,
  /** After this long without an answer the seller reads that not everything could be checked. */
  staleMs: 720 * minute,
  /** An ended listing the seller has not answered stops being shown. */
  endedShownMs: 30 * 24 * 60 * minute,
} as const;

/** Values as the seller sees them. */
export type EbayListingValues = Readonly<{ price: ChannelPublicationPrice; quantity: number }>;

export type ComparedEbayListing = Readonly<{
  externalListingId: string;
  variation: string;
  /** What Chase Sets last wanted has reached eBay. */
  sent: boolean;
  /** What Chase Sets wants on eBay. Without a price it only wants the listing off sale. */
  wanted: Readonly<{ price: ChannelPublicationPrice | null; quantity: number; hash: string }> | null;
}>;

export type EbayListingVerdict =
  /** eBay shows what Chase Sets would send. */
  | Readonly<{ kind: "same" }>
  /** Nothing can be said now. */
  | Readonly<{ kind: "unclear" }>
  | Readonly<{ kind: "different"; fingerprint: string; observed: EbayListingValues; wanted: EbayListingValues }>
  | Readonly<{ kind: "ended" | "relisted"; fingerprint: string }>;

export const lookDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Compares one listing on eBay with what the next send would leave there. */
export function compareEbayListing(
  input: Readonly<{
    listing: ComparedEbayListing;
    seen: EbayListingNow;
    sales: Pick<ReturnType<typeof weighEbaySales>, "unread" | "known">;
    /** What can be sold now, when it is known. */
    stock: number | null;
  }>,
): EbayListingVerdict {
  const { listing, seen, sales, stock } = input;
  const unclear = { kind: "unclear" } as const;
  if (seen.ended) {
    // Off sale is what Chase Sets wanted, and it ends a listing itself when eBay does not let it stay at zero.
    if (listing.wanted && !listing.wanted.price) return { kind: "same" };
    // The last one sold ends a listing too. Its order takes the stock out first.
    return sales.unread > 0 ? unclear : { kind: "ended", fingerprint: lookDigest(["ended"]) };
  }
  if (!seen.live || !seen.managedKind || seen.onHold || !seen.listingId) return unclear;
  if (seen.listingId !== listing.externalListingId)
    return { kind: "relisted", fingerprint: lookDigest(["relisted", seen.listingId]) };
  const { wanted } = listing;
  if (seen.sku === null || ebayVariation(seen.sku) !== listing.variation) return unclear;
  if (!listing.sent || !wanted || !seen.price || seen.available === null || stock === null) return unclear;
  const observed = { price: seen.price, quantity: seen.available };
  const expected = {
    price: wanted.price ?? observed.price,
    quantity: wanted.price
      ? ebayQuantityToShow({
          wanted: Math.min(wanted.quantity, stock),
          available: seen.available,
          unread: sales.unread,
          known: sales.known,
        })
      : 0,
  };
  const price =
    observed.price.amountMinor === expected.price.amountMinor && observed.price.currency === expected.price.currency
      ? null
      : observed.price;
  const quantity = observed.quantity === expected.quantity ? null : observed.quantity;
  if (!price && quantity === null) return { kind: "same" };
  return {
    kind: "different",
    // Only what differs, so a sale does not make an answered price change a new one.
    fingerprint: lookDigest([price && [price.amountMinor, price.currency], quantity, wanted.hash]),
    observed,
    wanted: expected,
  };
}
