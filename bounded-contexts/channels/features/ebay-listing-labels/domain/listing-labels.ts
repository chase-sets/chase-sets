import { createHash } from "node:crypto";
import {
  graderFits,
  matchEbayListings,
  type EbayOffer,
  type MatchScope,
  type Scan,
  type Stock,
} from "../../ebay-connection/domain/listing-matches";
import type { EbayLegacyListing, LegacyBlocker } from "../../ebay-connection/domain/legacy-listings";
import { EbaySetupError } from "../../ebay-connection/domain/setup-material";
import { ebaySku, ebayVariation } from "../../ebay-connection/domain/sku";

/** The most listings shown, and so confirmed and sent, at once. eBay takes far larger files. */
export const maximumLabels = 200;

/**
 * How often a seller's listings are read for labels in a rolling day, apart from the checks they ask for. A batch
 * usually needs at most six: one for the list, one before the file is sent and up to four to see the labels. A late
 * retry of the file, or a look that did not work, needs one more.
 */
export const labelReadsPerDay = 12;

/** A listing without a custom label (SKU), and the one it would get. */
export type LabelChoice = Readonly<{
  /** Names exactly this listing as eBay shows it, this inventory item and this label. */
  key: string;
  listingId: string;
  title: string | null;
  quantity: number | null;
  priceUsd: string | null;
  itemId: string;
  itemTitle: string;
  itemSubtitle: string | null;
  label: string;
}>;

/** Why a listing gets no label here. */
export type LabelSkip =
  | Exclude<LegacyBlocker, "missing-sku">
  | "labelled"
  // More than one inventory item fits, so none is certain.
  | "several-items"
  // An earlier label for it has no final answer from eBay yet.
  | "waiting";

export type LabelList = Readonly<{
  proof: string;
  /** Every listing that could get a label, also beyond the ones shown. */
  total: number;
  choices: readonly LabelChoice[];
  skipped: readonly Readonly<{ reason: LabelSkip; count: number; titles: readonly string[] }>[];
}>;

const shownTitles = 20;

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// eBay's limit for a SKU is 50 characters and a listing number has at most 19 digits
// (https://developer.ebay.com/devzone/xml/docs/reference/ebay/ReviseFixedPriceItem.html).
export const usableLabel = (label: string) => /^[A-Za-z0-9]{1,50}$/u.test(label);
export const usableListingId = (listingId: string) => /^[0-9]{1,19}$/u.test(listingId);

/**
 * The listings on a page of the Listing API that eBay calls single
 * (https://developer.ebay.com/develop/api/spec/listing.graphqls). Any other counts as one with variations.
 */
export function singleListings(body: unknown): string[] {
  type Page = { data?: { sellerListingSearch?: { activeListings?: { listings?: unknown } | null } | null } | null };
  const listings = (body as Page | null)?.data?.sellerListingSearch?.activeListings?.listings;
  return (Array.isArray(listings) ? listings : []).flatMap(
    (entry: { listing?: { __typename?: unknown; listingId?: unknown } | null } | null) =>
      entry?.listing?.__typename === "SingleSkuListing" && typeof entry.listing.listingId === "string"
        ? [entry.listing.listingId]
        : [],
  );
}

/**
 * Decides which of a seller's active listings can get a label. The listing check already knows how a listing
 * matches stock and what stops it, but it stops at a missing label. Here each listing without one is judged as if
 * it had a label nobody else uses, so whatever else is wrong with it still shows. A listing with variations may have
 * only one, so just the ones eBay calls single count as such.
 */
export function judgeListingLabels(
  scope: MatchScope,
  offers: readonly EbayOffer[],
  stock: readonly Stock[],
  previous: Scan | null,
  listings: readonly EbayLegacyListing[],
  single: ReadonlySet<string>,
  waiting: ReadonlySet<string>,
): LabelList {
  const listed = new Set(offers.map((offer) => offer.listingId));
  const outside = listings.filter((listing) => !listed.has(listing.listingId));
  const { rows } = matchEbayListings(
    scope,
    offers,
    stock,
    previous,
    { intent: "scan" },
    {
      status: "complete",
      listings: outside.map((listing) => {
        const [item] = listing.items;
        return listing.items.length === 1 && !item!.variation
          ? { ...listing, items: [{ ...item!, variation: digest(["no label", listing.listingId]) }] }
          : listing;
      }),
    },
  ).screen.legacy;
  const used = new Set([
    ...offers.map((offer) => offer.variation),
    ...listings.flatMap((listing) => listing.items.flatMap((item) => item.variation ?? [])),
  ]);
  const choices: LabelChoice[] = [];
  const skipped = new Map<LabelSkip, { count: number; titles: string[] }>();
  outside.forEach((listing, index) => {
    const skip = (reason: LabelSkip) => {
      const group = skipped.get(reason) ?? { count: 0, titles: [] };
      group.count++;
      if (listing.title && group.titles.length < shownTitles) group.titles.push(listing.title);
      skipped.set(reason, group);
    };
    if (!single.has(listing.listingId)) return skip("variations");
    const [item] = listing.items;
    if (listing.items.length === 1 && item!.variation) return skip("labelled");
    const blocker = rows[index]!.blocker;
    if (blocker) return skip(blocker === "missing-sku" ? "variations" : blocker);
    // The matcher found the copies this listing could be. Only one inventory item may be among them.
    const fits = stock.filter(
      (copy) =>
        (item!.certificate !== null || copy.product === item!.product) &&
        copy.certificate === item!.certificate &&
        copy.graded === (item!.certificate !== null) &&
        copy.quantity === item!.quantity &&
        copy.condition !== null &&
        graderFits(copy, listing.title) &&
        (item!.condition === null ? !copy.condition.startsWith("[") : copy.condition === item!.condition),
    );
    const itemIds = new Set(fits.map((copy) => copy.itemId));
    if (itemIds.size !== 1) return skip("several-items");
    const { itemId, title, subtitle } = fits[0]!;
    const label = ebaySku(itemId);
    if (used.has(ebayVariation(label))) return skip("listed-twice");
    if (!usableLabel(label) || !usableListingId(listing.listingId)) return skip("unmatched");
    if (waiting.has(listing.listingId)) return skip("waiting");
    choices.push({
      key: digest([scope.bindingId, scope.setupGeneration, listing, itemId, title, subtitle, label]),
      listingId: listing.listingId,
      title: listing.title,
      quantity: item!.quantity,
      priceUsd: item!.priceUsd,
      itemId,
      itemTitle: title,
      itemSubtitle: subtitle,
      label,
    });
  });
  return {
    proof: digest([scope.bindingId, choices.map(({ key }) => key)]),
    total: choices.length,
    choices,
    skipped: [...skipped].map(([reason, group]) => ({ reason, ...group })),
  };
}

export type LabelCommand =
  | Readonly<{ intent: "read" }>
  | Readonly<{ intent: "confirm"; proof: string; listings: readonly string[] }>;

const token = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

export function parseLabelCommand(value: unknown): LabelCommand {
  const refuse = (): never => {
    throw new EbaySetupError("invalid-selection");
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) return refuse();
  const { intent, proof, listings } = value as Record<string, unknown>;
  if (intent === "read" && Object.keys(value).length === 1) return { intent };
  if (
    intent !== "confirm" ||
    Object.keys(value).length !== 3 ||
    !token(proof) ||
    !Array.isArray(listings) ||
    !listings.length ||
    listings.length > maximumLabels ||
    !listings.every(token) ||
    new Set(listings).size !== listings.length
  )
    return refuse();
  return { intent, proof, listings };
}

/** What is known about a label that was sent. */
export const labelStatuses = [
  // Sent, without an answer yet.
  "sending",
  // eBay says it saved the label; the listing has not been read back yet.
  "accepted",
  // eBay's answer was lost or does not name the listing.
  "unknown",
  // The listing shows the label.
  "set",
  // eBay refused this listing.
  "refused",
  // The listing or its match changed after the seller confirmed, so nothing was sent.
  "changed",
  // Nothing reached eBay.
  "not-sent",
  // The listing still has no label after several looks.
  "not-set",
  // The listing has another label now.
  "replaced",
  // The listing is not active any more.
  "ended",
] as const;
export type LabelStatus = (typeof labelStatuses)[number];

/** Waits before each look at a listing whose label has no final answer: a little over seven hours in all. */
export const readBackDelays = [120, 600, 3600, 6 * 3600] as const;

/** Waits after looks in a row that did not work, so that a day without eBay costs only a few of the day's reads. */
export const failedLookDelays = [3600, 2 * 3600, 4 * 3600, 24 * 3600] as const;

/** What a listing read from eBay says about a label sent to it earlier. Null while it says nothing certain. */
export function settledStatus(
  sent: Readonly<{ listingId: string; label: string; looks: number }>,
  listings: ReadonlyMap<string, EbayLegacyListing>,
): Extract<LabelStatus, "set" | "replaced" | "ended" | "not-set"> | null {
  const listing = listings.get(sent.listingId);
  if (!listing) return "ended";
  const variation = listing.items.length === 1 ? listing.items[0]!.variation : null;
  if (variation) return variation === ebayVariation(sent.label) ? "set" : "replaced";
  // eBay may show a new label late, so one look without it proves nothing.
  return sent.looks >= readBackDelays.length ? "not-set" : null;
}
