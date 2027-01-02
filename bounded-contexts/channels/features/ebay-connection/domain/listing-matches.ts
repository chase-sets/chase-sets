import { createHash } from "node:crypto";
import { identifyingCertificate, titleNamesGrader } from "./condition";
import { EbaySetupError } from "./setup-material";
import type { EbayOfferBlocker, EbayUnknownQuantity } from "./offer-details";
import { ebaySku, ebayVariation } from "./sku";
import type { ChannelExistingOffer } from "../../listing-composition/domain/contracts";
import { deriveChannelListingId } from "../../listing-composition/domain/canonical";
import {
  legacyBlocker,
  maximumAdoptions,
  type LegacyBlocker,
  type LegacyCensus,
  type LegacyProgress,
} from "./legacy-listings";

export type EbayOffer = Readonly<{
  listingId: string;
  offerId: string;
  variation: string;
  title: string | null;
  product: string | null;
  location: string | null;
  condition: string | null;
  certificate: string | null;
  quantity: number | null;
  priceUsd: string | null;
  supported: boolean;
  /** Units eBay has sold from this listing so far, when it says. */
  sold?: number | null;
  /** Nothing is wrong with the listing except that it has no stock left. */
  soldOut?: boolean;
  /** eBay says the listing is over. Absent while it is up, or when eBay does not say. */
  ended?: boolean;
  /** The Inventory API gave no card details, or a grader and grade without the certificate. */
  undescribed?: boolean;
  /** What the Inventory API said of a quantity that is not known. */
  unknownQuantity?: EbayUnknownQuantity;
  /** Why the listing can't be managed, first reason first. Absent on checks saved before it was kept. */
  blockers?: readonly EbayOfferBlocker[];
}>;

export type ListingCheckpoint = {
  census: string;
  checked: number;
  total: number;
  offers: EbayOffer[];
  legacy?: LegacyProgress;
};

export type Stock = Readonly<{
  listingId: string;
  itemId: string;
  revision: string;
  product: string | null;
  publishQuantity?: number;
  location: string;
  // Null when eBay has no known equivalent: the copy can be recognized, never matched.
  condition: string | null;
  graded: boolean;
  certificate: string | null;
  // The slab's grading company when eBay has no name for it: its condition fits any such company's slab. Absent
  // otherwise, which keeps the proof of stock without one unchanged.
  unnamedGrader?: string;
  quantity: number;
  priceUsd: string | null;
  title: string;
  subtitle: string | null;
}>;

type Link = ChannelExistingOffer;
export type Assignment = Link & { managed: boolean };
export type MatchScope = Readonly<{
  connectionId: string;
  bindingId: string;
  setupGeneration: number;
  writable: boolean;
}>;
export type Scan = {
  connectionId: string;
  bindingId: string;
  setupGeneration: number;
  heldItems: string[];
  heldProducts: string[];
  unidentified: boolean;
  assigned: Assignment[];
  dismissed: string[];
  proof: string;
  // Absent on scans committed before the listing census existed; publication
  // treats anything but "complete" as unknown listings outside Chase Sets.
  legacy?: LegacyCensus["status"];
  // Listings Chase Sets asked eBay to move into the Inventory API, unless eBay refused.
  // Written before the request, so a move without a clear answer is known too. Their offers
  // carry the location eBay created for the move, so matching ignores that location.
  adopted?: string[];
};
type Command =
  | { intent: "scan" }
  | { intent: "review" | "manage"; proof: string; choices: string[]; confirmUnknown?: boolean }
  | { intent: "adopt"; proof: string; choices: string[]; confirm: true };

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function token(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}
export function parseMatchCommand(body: unknown): Command {
  if (!body || typeof body !== "object") throw new EbaySetupError("invalid-selection");
  const { intent, proof, choices, confirmUnknown, confirm } = body as Record<string, unknown>;
  if (intent === "scan" && Object.keys(body).length === 1) return { intent };
  if (intent === "adopt") {
    if (
      !token(proof) ||
      Object.keys(body).length !== 4 ||
      typeof confirm !== "boolean" ||
      !Array.isArray(choices) ||
      !choices.length ||
      choices.length > maximumAdoptions ||
      !choices.every(token) ||
      new Set(choices).size !== choices.length
    )
      throw new EbaySetupError("invalid-selection");
    // A move is one-way on eBay, so the seller states it each time.
    if (!confirm) throw new EbaySetupError("move-unconfirmed");
    return { intent, proof, choices, confirm };
  }
  if (
    (intent !== "review" && intent !== "manage") ||
    !token(proof) ||
    Object.keys(body).length !== (confirmUnknown === undefined ? 3 : 4) ||
    (confirmUnknown !== undefined && (intent !== "review" || typeof confirmUnknown !== "boolean")) ||
    !Array.isArray(choices) ||
    choices.length > 1000 ||
    !choices.every(token) ||
    new Set(choices).size !== choices.length ||
    (intent === "manage" && choices.length)
  )
    throw new EbaySetupError("invalid-selection");
  return { intent, proof, choices, confirmUnknown: confirmUnknown === true };
}

// The copies a listing could be selling: the same slab, else the same ePID, else
// the seller's own SKU. A slab's certificate outranks an ePID, which names a
// printing. Stock repeats once per ePID it answers to, so each copy counts once.
function copies(
  stock: readonly Stock[],
  listed: Readonly<{ product: string | null; variation: string | null; certificate: string | null }>,
) {
  const certificate = identifyingCertificate(listed.certificate);
  const slab = certificate ? stock.filter((item) => item.certificate === certificate) : [];
  const found = slab.length
    ? slab
    : stock.filter((item) =>
        listed.product
          ? item.product === listed.product
          : [item.itemId, ebaySku(item.itemId)].some((sku) => ebayVariation(sku) === listed.variation),
      );
  return distinct(found);
}
function distinct(stock: readonly Stock[]) {
  const key = (item: Stock) => JSON.stringify([item.listingId, item.itemId, item.location, item.condition]);
  return [...new Map(stock.map((item) => [key(item), item])).values()];
}

// A listing that states no card condition, such as a sealed box, matches only
// stock whose condition needs no descriptor either.
function sameCondition(stocked: string | null, listed: string | null) {
  return stocked !== null && (listed === null ? !stocked.startsWith("[") : stocked === listed);
}

/** Whether a listing's title leaves no doubt about a slab whose grading company eBay can't name. */
export const graderFits = (item: Stock, title: string | null) =>
  item.unnamedGrader === undefined || titleNamesGrader(title, item.unnamedGrader);

// The scan itself is the committed link. A publication identity is installed
// on the listing stream only after the seller approves the management preview.
export function matchEbayListings(
  scope: MatchScope,
  observed: readonly EbayOffer[],
  stock: readonly Stock[],
  previous: Scan | null,
  command: Command,
  census: LegacyCensus,
  // Listings of a move that just ended which may have moved. They are not offered again on this list.
  open: readonly string[] = [],
) {
  // Selling changes some of these on its own and the rest only explain the others, so they never
  // undo what the seller reviewed or dismissed.
  const offers = observed.map(
    ({
      sold: _sold,
      soldOut: _soldOut,
      ended: _ended,
      undescribed: _undescribed,
      unknownQuantity: _unknownQuantity,
      blockers: _blockers,
      ...offer
    }): EbayOffer => offer,
  );
  const blocked = new Map(observed.map((offer) => [offer.offerId, offer.blockers?.[0]]));
  const soldOut = new Set(observed.filter((offer) => offer.soldOut).map((offer) => offer.offerId));
  const over = new Set(observed.filter((offer) => offer.ended).map((offer) => offer.offerId));
  const prior = previous?.bindingId === scope.bindingId ? previous : null;
  const sameConnection = prior?.connectionId === scope.connectionId && prior.setupGeneration === scope.setupGeneration;
  const active = (prior?.assigned ?? []).filter((link) =>
    offers.some(
      (o) =>
        o.offerId === link.externalOfferId ||
        (o.listingId === link.externalListingId && o.variation === link.variation),
    ),
  );
  const ended = (prior?.assigned ?? []).filter(
    (link) => link.managed && link.connectionId === scope.connectionId && !active.includes(link),
  );
  // A listing the Inventory API already reports is not also a legacy listing.
  const listed = new Set(offers.map((o) => o.listingId));
  const legacy = census.status === "complete" ? census.listings.filter((l) => !listed.has(l.listingId)) : [];
  // The Inventory API can leave out a title, or give one that can't be shown. The search's is only shown in its place.
  const titles = new Map(census.status === "complete" ? census.listings.map((l) => [l.listingId, l.title]) : []);
  const adopted = new Set(
    (prior?.adopted ?? []).filter((id) => listed.has(id) || legacy.some((l) => l.listingId === id)),
  );
  // All a seller may have to tell an unknown listing by is its title from the search, so an answer is about that title.
  const shownTitle = (offer: EbayOffer) =>
    offer.title === null && !offer.product && !copies(stock, offer).length
      ? (titles.get(offer.listingId) ?? null)
      : null;
  const shownTitles = offers.flatMap((offer) => {
    const title = shownTitle(offer);
    return title === null ? [] : [[offer.offerId, title]];
  });
  // Without legacy listings, moves or such titles, the digest (and every earlier proof) is unchanged.
  const snapshot = digest([
    scope,
    offers,
    stock,
    ...(legacy.length || adopted.size ? [legacy, [...adopted].sort()] : []),
    ...(shownTitles.length ? [{ shownTitles }] : []),
  ]);
  const certificates = new Map<string, number>();
  for (const certificate of [
    ...offers.map((o) => o.certificate),
    ...legacy.flatMap((l) => l.items.map((i) => i.certificate)),
  ])
    if (certificate) certificates.set(certificate, (certificates.get(certificate) ?? 0) + 1);
  if (
    command.intent !== "scan" &&
    (!sameConnection ||
      !scope.writable ||
      command.proof !== prior.proof ||
      previous?.proof !==
        digest([
          snapshot,
          prior.assigned.map((link) => [link.externalOfferId, link.listingId, link.managed]),
          prior.dismissed,
        ]))
  )
    throw new EbaySetupError("generation-conflict");
  const selected = new Set(command.intent === "review" ? command.choices : []);
  const dismissed: string[] = [];
  const rows = offers.map((offer) => {
    const base = {
      title: offer.title ?? titles.get(offer.listingId) ?? null,
      quantity: offer.quantity,
      priceUsd: offer.priceUsd,
      certificate: offer.certificate,
      ...(over.has(offer.offerId) ? { ended: true } : {}),
    };
    const duplicate =
      (offer.certificate !== null && certificates.get(offer.certificate)! > 1) ||
      offers.some(
        (other) => other !== offer && other.listingId === offer.listingId && other.variation === offer.variation,
      );
    const identity = copies(stock, offer);
    const candidates = identity.filter(
      (item) =>
        item.condition !== null &&
        item.condition === offer.condition &&
        // A certificate names one physical card, wherever eBay says the listing ships from.
        (item.location === offer.location ||
          adopted.has(offer.listingId) ||
          identifyingCertificate(offer.certificate) !== null) &&
        item.quantity === offer.quantity &&
        item.graded === Boolean(offer.certificate) &&
        item.certificate === offer.certificate &&
        graderFits(item, base.title),
    );
    const previousLink = active.find(
      (link) =>
        link.externalOfferId === offer.offerId ||
        (link.externalListingId === offer.listingId && link.variation === offer.variation),
    );
    const matched =
      previousLink &&
      candidates.find(
        (item) =>
          previousLink.externalListingId === offer.listingId &&
          previousLink.externalOfferId === offer.offerId &&
          previousLink.variation === offer.variation &&
          previousLink.listingId === item.listingId &&
          previousLink.inventoryItemId === item.itemId,
      );
    const available = candidates.filter(
      (item) => !active.some((link) => link.listingId === item.listingId || link.inventoryItemId === item.itemId),
    );
    // A title from the search can decide a match too, so a corrected one asks the seller again.
    const searched =
      shownTitle(offer) !== null || (offer.title === null && identity.some((item) => item.unnamedGrader !== undefined));
    const dismissal = digest([
      offer,
      identity.map((item) => [item.listingId, item.itemId]),
      ...(searched ? [base.title] : []),
    ]);
    return { offer, base, duplicate, identity, candidates, previousLink, matched, available, dismissal };
  });
  const assigned: Assignment[] = [];
  const approved: Link[] = [];
  const heldItems = new Set<string>(),
    heldProducts = new Set<string>();
  let unidentified = false,
    priceChanges = 0,
    quantityChanges = 0,
    pending = 0;
  const visible = rows.map((row) => {
    const { offer, base, duplicate, identity, candidates, previousLink, matched, available, dismissal } = row;
    const display = (status: string, dismissKey: string | null = null) => ({
      ...base,
      status,
      choices: [],
      leaveKey: null,
      dismissKey,
    });
    const hold = () => {
      for (const item of candidates.length ? candidates : identity) heldItems.add(item.itemId);
      if (!identity.length && offer.product) heldProducts.add(offer.product);
      if (!offer.product && !identity.length && !previousLink) unidentified = true;
      if (previousLink) {
        heldItems.add(previousLink.inventoryItemId);
        assigned.push(previousLink);
      }
    };
    if (scope.writable && !offer.product && !identity.length && !previousLink) {
      const dismissKey = digest([snapshot, offer.offerId, "dismiss-unknown", dismissal]);
      if (
        selected.delete(dismissKey) ||
        (command.intent === "review" && command.confirmUnknown) ||
        prior?.dismissed.includes(dismissal)
      ) {
        dismissed.push(dismissal);
        return display("unmatched");
      }
      unidentified = true;
      return display("unknown", dismissKey);
    }
    // Once the seller manages this identity, price and stock changes are
    // updates to publish, not reasons to rematch it as a new offer.
    if (
      scope.writable &&
      !duplicate &&
      (offer.supported || soldOut.has(offer.offerId)) &&
      previousLink?.managed &&
      previousLink.connectionId === scope.connectionId &&
      previousLink.externalOfferId === offer.offerId &&
      previousLink.externalListingId === offer.listingId &&
      previousLink.variation === offer.variation
    ) {
      assigned.push(previousLink);
      return display("managed");
    }
    if (!scope.writable || duplicate || !offer.supported || (previousLink && !matched)) {
      hold();
      const blocker = scope.writable && !duplicate && !offer.supported && blocked.get(offer.offerId);
      return { ...display(duplicate ? "duplicate" : "unsupported"), ...(blocker ? { blocker } : {}) };
    }
    if (!previousLink && prior?.dismissed.includes(dismissal)) {
      dismissed.push(dismissal);
      return display("unmatched");
    }
    const unique =
      available.length === 1 &&
      !rows.some((other) => other !== row && other.available.some((item) => item.itemId === available[0]!.itemId));
    const choices = available.map((item) => ({ item, key: digest([snapshot, offer.offerId, item.listingId]) }));
    const chosen = choices.filter(({ key }) => selected.has(key));
    if (chosen.length > 1) throw new EbaySetupError("invalid-selection");
    const pick = matched ?? (unique ? available[0] : chosen[0]?.item);
    if (!pick) {
      const leaveKey = digest([snapshot, offer.offerId, "leave-unmatched", dismissal]);
      if (selected.delete(leaveKey)) {
        dismissed.push(dismissal);
        return display("unmatched");
      }
      hold();

      if (!choices.length) return { ...display("unmatched"), leaveKey };
      return {
        ...base,
        leaveKey,
        dismissKey: null,
        status: "review",
        choices: choices.map(({ item, key }) => ({
          key,
          title: item.title,
          subtitle: item.subtitle,
          quantity: item.quantity,
          priceUsd: item.priceUsd,
        })),
      };
    }
    if (chosen[0]) selected.delete(chosen[0].key);
    if (assigned.some((link) => link.inventoryItemId === pick.itemId || link.listingId === pick.listingId))
      throw new EbaySetupError("invalid-selection");
    const link: Link = {
      connectionId: scope.connectionId,
      bindingId: scope.bindingId,
      channelListingId: deriveChannelListingId(scope.connectionId, pick.listingId),
      listingId: pick.listingId,
      inventoryItemId: pick.itemId,
      externalListingId: offer.listingId,
      externalOfferId: offer.offerId,
      variation: offer.variation,
    };
    const alreadyManaged = previousLink?.connectionId === scope.connectionId && previousLink.managed;
    if (!alreadyManaged && command.intent === "manage") {
      if (!matched) throw new EbaySetupError("generation-conflict");
      approved.push(link);
    }
    const managed = alreadyManaged || command.intent === "manage";
    assigned.push({ ...link, managed });
    if (!managed) {
      pending++;
      if (pick.priceUsd === null || Number(pick.priceUsd) !== Number(offer.priceUsd)) priceChanges++;
      if ((pick.publishQuantity ?? pick.quantity) !== offer.quantity) quantityChanges++;
    }
    return display(managed ? "managed" : "linked");
  });
  const moves = new Set(command.intent === "adopt" ? command.choices : []);
  const adopt: string[] = [];
  const legacyFacts = legacy.map((listing) => {
    const identity = distinct(listing.items.flatMap((entry) => copies(stock, entry)));
    // Only a single-item listing can name one copy: the same quantity, condition,
    // grade and certificate. A move is one way, so what could not be linked
    // afterwards is not offered.
    const single = listing.items.length === 1 ? listing.items[0]! : null;
    const candidates = single
      ? identity.filter(
          (item) =>
            sameCondition(item.condition, single.condition) &&
            item.quantity === single.quantity &&
            item.graded === (single.certificate !== null) &&
            item.certificate === single.certificate &&
            graderFits(item, listing.title),
        )
      : [];
    return { listing, identity, candidates };
  });
  // Two live listings of one product, SKU or copy would sell it twice. Distinct
  // graded certificates are distinct cards even under one product.
  const sameProduct = (a: { product: string | null; certificate: string | null }, b: typeof a) =>
    a.product !== null &&
    a.product === b.product &&
    !(a.certificate !== null && b.certificate !== null && a.certificate !== b.certificate);
  const offerItems = new Set(
    rows.flatMap((row) => [
      ...row.candidates.map((item) => item.itemId),
      ...(row.previousLink ? [row.previousLink.inventoryItemId] : []),
    ]),
  );
  const listedTwice = (index: number) => {
    const { listing, candidates } = legacyFacts[index]!;
    const others = legacyFacts.filter((_, other) => other !== index);
    return (
      listing.items.some(
        (entry) =>
          (entry.variation !== null &&
            (offers.some((o) => o.variation === entry.variation) ||
              others.some((other) => other.listing.items.some((i) => i.variation === entry.variation)))) ||
          offers.some((o) => sameProduct(entry, o)) ||
          others.some((other) => other.listing.items.some((i) => sameProduct(entry, i))),
      ) ||
      candidates.some(
        (item) =>
          offerItems.has(item.itemId) || others.some((other) => other.candidates.some((c) => c.itemId === item.itemId)),
      )
    );
  };
  const legacyRows = legacyFacts.map(({ listing, identity, candidates }, index) => {
    // A live listing outside Chase Sets reserves every copy it could be.
    for (const item of identity) heldItems.add(item.itemId);
    for (const entry of listing.items)
      if (entry.product && !copies(stock, entry).length) heldProducts.add(entry.product);
    // A product eBay names but the inventory does not have is "missing": held,
    // never moved, and not a question about an unknown listing.
    let match: "matched" | "missing" | "unknown" | "unmatched" = identity.length
      ? "matched"
      : listing.items.some((entry) => entry.product)
        ? "missing"
        : "unknown";
    // The seller's answer for this listing alone.
    let dismissKey: string | null = null;
    if (match === "unknown") {
      const dismissal = digest(["legacy", listing]);
      const key = digest([snapshot, "dismiss-unknown", dismissal]);
      if (
        scope.writable &&
        (selected.delete(key) ||
          (command.intent === "review" && command.confirmUnknown) ||
          prior?.dismissed.includes(dismissal))
      ) {
        dismissed.push(dismissal);
        match = "unmatched";
      } else {
        unidentified = true;
        if (scope.writable) dismissKey = key;
      }
    }
    const blocker: LegacyBlocker | null = open.includes(listing.listingId)
      ? "move-open"
      : listing.items.some((entry) => entry.certificate && certificates.get(entry.certificate)! > 1)
        ? "duplicate"
        : listedTwice(index)
          ? "listed-twice"
          : (legacyBlocker(listing) ?? (!identity.length ? "unmatched" : !candidates.length ? "stock" : null));
    const adoptKey = scope.writable && !blocker ? digest([snapshot, "adopt", listing.listingId]) : null;
    if (adoptKey && moves.delete(adoptKey)) adopt.push(listing.listingId);
    const single = listing.items.length === 1 ? listing.items[0]! : null;
    return {
      title: listing.title,
      quantity: single?.quantity ?? null,
      priceUsd: single?.priceUsd ?? null,
      certificate: single?.certificate ?? null,
      items: listing.items.length,
      match,
      matches: identity.length,
      blocker,
      adoptKey,
      dismissKey,
    };
  });
  if (selected.size || moves.size || (command.intent === "manage" && !approved.length))
    throw new EbaySetupError("generation-conflict");
  if (command.intent === "adopt" && !adopt.length) throw new EbaySetupError("generation-conflict");
  const count = (status: string) => visible.filter((row) => row.status === status).length;
  const linked = count("linked") + count("managed"),
    needsReview = count("review"),
    unknown = count("unknown") + legacyRows.filter((row) => row.match === "unknown").length;
  const proof = digest([
    snapshot,
    assigned.map((link) => [link.externalOfferId, link.listingId, link.managed]),
    dismissed,
  ]);
  const scan: Scan = {
    connectionId: scope.connectionId,
    bindingId: scope.bindingId,
    setupGeneration: scope.setupGeneration,
    heldItems: [...heldItems].sort(),
    heldProducts: [...heldProducts].sort(),
    unidentified,
    assigned,
    dismissed,
    proof,
    legacy: census.status,
    ...(adopted.size ? { adopted: [...adopted].sort() } : {}),
  };
  return {
    approved,
    ended,
    adopt,
    scan,
    screen: {
      found: visible.length,
      needsAccess: !scope.writable,
      linked,
      pending,
      priceChanges,
      quantityChanges,
      needsReview,
      unknown,
      untouched: visible.length - linked - needsReview,
      rows: visible,
      proof,
      held: unidentified || heldItems.size > 0 || heldProducts.size > 0 || census.status !== "complete",
      canReview: scope.writable && (unknown > 0 || visible.some((row) => row.leaveKey !== null)),
      legacy: {
        census: census.status,
        adoptable: legacyRows.filter((row) => row.adoptKey !== null).length,
        rows: legacyRows,
      },
    },
  };
}
