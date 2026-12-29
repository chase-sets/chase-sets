import { readEbayConditionKey } from "./condition";
import type { EbayLegacyItem, LegacyBlocker, LegacyCensus } from "./legacy-listings";
import type { Assignment, EbayOffer } from "./listing-matches";

/** Why Chase Sets can't manage an eBay offer. Names only, so they can be logged. */
export type EbayOfferBlocker =
  | Extract<LegacyBlocker, "format" | "marketplace" | "on-hold" | "lot" | "price" | "quantity" | "grading">
  | "ended"
  | "inactive"
  | "sold-out"
  // One graded certificate names one card, so more than one copy can't be right.
  | "copies"
  // A condition detail is there but has no readable value.
  | "unreadable"
  | "grader"
  | "grade"
  | "certificate"
  // eBay gave a card's condition without its details, and the listing search has none for it.
  | "descriptors"
  // The Inventory API and the listing search say different things about one card.
  | "contradiction";

// The facts whose absence is worth a line in the log; the others are the listing as the seller made it.
const facts: ReadonlySet<EbayOfferBlocker> = new Set([
  "price",
  "quantity",
  "unreadable",
  "grader",
  "grade",
  "certificate",
  "grading",
  "descriptors",
  "contradiction",
]);
// eBay's conditions for a graded and an ungraded card. Each needs its details to be compared with stock.
const cardConditions: ReadonlySet<string> = new Set(["LIKE_NEW", "USED_VERY_GOOD"]);

export function usable(blockers: readonly EbayOfferBlocker[]) {
  return {
    soldOut: blockers.length === 1 && blockers[0] === "sold-out",
    supported: !blockers.length,
    ...(blockers.length ? { blockers } : {}),
  };
}

function same(offer: EbayOffer, link: Assignment) {
  return (
    link.externalOfferId === offer.offerId &&
    link.externalListingId === offer.listingId &&
    link.variation === offer.variation
  );
}

/**
 * Completes offers whose card details the Inventory API left out with what the listing search of the
 * same check says of the same listing and SKU. A listing made elsewhere and moved can have a grader,
 * grade and certificate that its inventory item does not repeat. What the Inventory API did say always
 * stands; where the two differ, the listing can't be managed.
 */
export function describeEbayOffers(
  offers: readonly EbayOffer[],
  census: LegacyCensus,
  connectionId: string,
  assigned: readonly Assignment[],
): EbayOffer[] {
  const found = new Map<string, EbayLegacyItem>();
  if (census.status === "complete")
    for (const listing of census.listings)
      if (listing.items.length === 1) found.set(listing.listingId, listing.items[0]!);
  return offers.map((offer) => {
    if (!offer.undescribed) return offer;
    const item = found.get(offer.listingId);
    const completed = complete(offer, item?.variation === offer.variation ? item : null);
    if (completed.supported || completed.soldOut) return completed;
    // The seller already confirmed this listing with its details, so a search that did not run, or no
    // longer has them, does not stop price and stock updates.
    return assigned.some((link) => link.managed && link.connectionId === connectionId && same(offer, link))
      ? settled(offer, unnumbered(offer))
      : completed;
  });
}

function complete(offer: EbayOffer, item: EbayLegacyItem | null): EbayOffer {
  const blocked = (added: EbayOfferBlocker) => settled(offer, [...(offer.blockers ?? []), added]);
  // A condition with details here has the grader and grade, and only lacks the certificate.
  const partly = offer.condition?.startsWith("[") ?? false;
  if (!item) return !offer.condition || cardConditions.has(offer.condition) ? blocked("descriptors") : offer;
  if (item.graded === "partial") return blocked("grading");
  if (!item.condition) return partly ? blocked("contradiction") : offer;
  const stated = readEbayConditionKey(item.condition);
  if (offer.condition && offer.condition !== (partly ? item.condition : stated.condition))
    return blocked("contradiction");
  if (!stated.readable) return blocked("grading");
  const blockers = unnumbered(offer);
  if (item.certificate && offer.quantity !== null && offer.quantity > 1) blockers.push("copies");
  return settled({ ...offer, condition: item.condition, certificate: item.certificate }, blockers);
}

function settled({ blockers: _before, ...offer }: EbayOffer, blockers: readonly EbayOfferBlocker[]): EbayOffer {
  return { ...offer, ...usable(blockers) };
}

// What else stops the listing when the Inventory API need not name its certificate.
function unnumbered(offer: EbayOffer) {
  return (offer.blockers ?? []).filter((blocker) => blocker !== "certificate");
}

/** How many live listings lack a fact, and which: names and counts only. Null when none does. */
export function missingEbayFacts(offers: readonly EbayOffer[]) {
  const names = new Map<string, number>();
  let listings = 0;
  for (const offer of offers) {
    const missing = offer.ended ? [] : (offer.blockers ?? []).filter((blocker) => facts.has(blocker));
    if (missing.length) listings++;
    for (const name of missing) names.set(name, (names.get(name) ?? 0) + 1);
  }
  if (!listings) return null;
  return {
    listings,
    missing: [...names]
      .map(([name, count]) => `${name} ${count}`)
      .sort()
      .join(", "),
  };
}
