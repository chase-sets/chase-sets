import { createHash } from "node:crypto";
import { ebayHosts, type EbayGrant } from "../domain/configuration";
import { ebayCertificate, ebayConditionKey, identifyingCertificate } from "../domain/condition";
import type { Assignment, EbayOffer, ListingCheckpoint } from "../domain/listing-matches";
import {
  usable,
  type EbayOfferBlocker,
  type EbayQuantityPart,
  type EbayUnknownQuantity,
} from "../domain/offer-details";
import { EbayAnswerRefused, EbayAnswerStopped, failed, identifier, kind, shape } from "./provider-answers";
import type { SetupRead } from "./setup-listing";

const pageSize = 100;
// Total safety cap across all resumable provider passes. Each pass still uses
// the existing 100-row pages and caller deadline.
export const maximumScanCandidates = 5000;
function incomplete(part: string, found: string): never {
  throw new EbayAnswerStopped("incomplete", part, found);
}
function record(part: string, value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) incomplete(part, kind(value));
  return value as Record<string, unknown>;
}
function text(value: unknown, limit = 128) {
  return typeof value === "string" ? identifier(value, limit) : null;
}

// eBay's number for "This Offer is not available", which it answers instead of an empty list.
const offerMissing = 25713;

// A partial page must never make an offer (or a second copy of a slab) disappear.
// Only request addresses we constructed, never follow provider-supplied links.
async function pages(
  read: SetupRead,
  grant: EbayGrant,
  signal: AbortSignal,
  path: string,
  key: "offers" | "inventoryItems",
  // For the offers of a SKU nothing is linked to, eBay may say in its own words that there are none.
  mayBeMissing = false,
) {
  const inventory = `${ebayHosts(grant.environment).api}/sell/inventory/v1`;
  const rows: Record<string, unknown>[] = [];
  const seen = new Map<string, string>();
  let received = 0;
  let offset = 0;
  let total: number | undefined;
  do {
    signal.throwIfAborted();
    const url = inventory + path + (path.includes("?") ? "&" : "?") + "limit=100&offset=" + offset;
    let answer: unknown;
    try {
      answer = await read(url, grant.accessToken, signal);
    } catch (error) {
      if (
        mayBeMissing &&
        received === 0 &&
        error instanceof EbayAnswerRefused &&
        (error.status === 404 || error.status === 400) &&
        error.errorIds.includes(offerMissing)
      )
        return rows;
      console.warn("[channels] a seller's eBay offers could not be read", { part: key, received, ...failed(error) });
      throw error;
    }
    const body = record(key, answer);
    const page = body[key] === undefined && body.total === 0 ? [] : body[key];
    if (!Array.isArray(page)) incomplete(key, shape(body));
    if (typeof body.total !== "number" || !Number.isSafeInteger(body.total) || body.total < 0)
      incomplete(`${key}.total`, kind(body.total));
    if (body.total > maximumScanCandidates) incomplete(`${key}.total`, "too many");
    if (total !== undefined && body.total !== total) incomplete(`${key}.total`, "changed between pages");
    if (page.length > pageSize) incomplete(key, `${page.length} on a page`);
    if (body.offset !== undefined && body.offset !== offset) incomplete(`${key}.offset`, "another page");
    // eBay documents an item page's size as the number of pages, and sends the number of items.
    if (
      body.size !== undefined &&
      body.size !== page.length &&
      !(key === "inventoryItems" && body.size === Math.ceil(body.total / pageSize))
    )
      incomplete(`${key}.size`, `${kind(body.size)}, not ${page.length}`);
    total = body.total;
    const pageRows = page.map((row) => record(key, row));
    const kept: Record<string, unknown>[] = [];
    if (key === "offers") {
      const pageSeen = new Set<string>();
      for (const row of pageRows) {
        const offerId = identifier(row.offerId);
        const listingId = identifier(record("offers.listing", row.listing ?? {}).listingId);
        const identity = offerId ?? (listingId ? `listing:${listingId}` : null);
        const pair = offerId && listingId ? `${offerId}\u0000${listingId}` : identity;
        if (identity && pageSeen.has(identity)) incomplete("offers.offerId", "given twice");
        if (identity) {
          pageSeen.add(identity);
          if (seen.has(identity) && seen.get(identity) !== pair) incomplete("offers.offerId", "changed between pages");
          // An exact repeat from an earlier page collapses to the first observation.
          if (seen.has(identity)) continue;
          seen.set(identity, pair ?? identity);
        }
        kept.push(row);
      }
    } else kept.push(...pageRows);
    received += pageRows.length;
    rows.push(...kept);
    if (received > total || (received === total && body.next) || (received < total && !body.next))
      incomplete(`${key}.next`, `${received} of ${total}, ${body.next ? "with" : "without"} another page`);
    if (received < total && page.length !== pageSize) incomplete(key, `${page.length} on a page before the last`);
    offset = nextOffset(body.next, offset, received);
  } while (received < total);
  return rows;
}

// eBay documents `offset` as the page's number, but other eBay reads count rows. Its link to the next
// page shows which; the link is only looked at, never followed.
function nextOffset(next: unknown, offset: number, received: number) {
  const said = typeof next === "string" ? /[?&]offset=(\d{1,6})(?:&|$)/u.exec(next) : null;
  return said && Number(said[1]) === offset + 1 ? offset + 1 : received;
}

function descriptors(item: Record<string, unknown>, unread: (part: string, found: string) => void) {
  const entries = item.conditionDescriptors ?? [];
  if (!Array.isArray(entries)) incomplete("conditionDescriptors", kind(entries));
  const descriptors = new Map<string, string>();
  let readable = true;
  for (const entry of entries as unknown[]) {
    const row = record("conditionDescriptors", entry);
    const id = text(row.name);
    if (!id) incomplete("conditionDescriptors.name", shape(row));
    if (descriptors.has(id)) incomplete("conditionDescriptors.name", "given twice");
    const value =
      id === "27503"
        ? text(row.additionalInfo, 30)
        : Array.isArray(row.values) && row.values.length === 1
          ? text(row.values[0])
          : null;
    if (!value) {
      readable = false;
      unread(
        /^\d{1,8}$/u.test(id) ? id : "unnamed",
        shape(row) + (Array.isArray(row.values) ? `, ${row.values.length} values` : ""),
      );
    }
    // A descriptor without one readable value stays in the key, so it equals no stock.
    descriptors.set(id, value ?? "");
  }
  const grader = descriptors.get("27501");
  const grade = descriptors.get("27502");
  const certificate = ebayCertificate(descriptors.get("27503"));
  const blockers: EbayOfferBlocker[] = [];
  if (!readable) blockers.push("unreadable");
  else if (grade || grader || certificate) {
    if (!grader) blockers.push("grader");
    if (!grade) blockers.push("grade");
    if (!identifyingCertificate(certificate)) blockers.push("certificate");
  }
  // eBay leaves out details it was not given here, as for a listing made elsewhere and moved.
  const undescribed = !descriptors.size || (readable && Boolean(grader && grade) && !descriptors.has("27503"));
  descriptors.delete("27503");
  const condition = text(item.condition);
  return {
    certificate,
    // eBay's descriptor IDs, not translated labels.
    conditionKey: condition && ebayConditionKey({ condition, descriptors: [...descriptors] }),
    blockers,
    undescribed,
  };
}

function count(value: unknown) {
  return Number.isSafeInteger(value) ? Number(value) : null;
}

// eBay need not repeat a published offer's quantity when the item has one of its own, and shows
// buyers the smaller of the two when both are set. A quantity that is there but can't be read is
// unknown: the item's does not stand in for it.
// https://developer.ebay.com/api-docs/sell/inventory/resources/offer/methods/getOffers
function shownQuantity(item: Record<string, unknown>, offered: unknown) {
  const stocked = count(at(at(item.availability, "shipToLocationAvailability"), "quantity"));
  if (offered === undefined || offered === null) return stocked;
  const quantity = count(offered);
  return quantity === null || stocked === null ? quantity : Math.min(quantity, stocked);
}

function at(value: unknown, key: string) {
  return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

/** Which quantity was not there, and which was there without a readable number. */
function unknownQuantity(item: Record<string, unknown>, offered: unknown): EbayUnknownQuantity {
  const part = (value: unknown): EbayQuantityPart =>
    value === undefined || value === null ? "absent" : (count(value) ?? -1) < 0 ? "unreadable" : "read";
  const general = at(item.availability, "shipToLocationAvailability");
  // Something else in the place of eBay's containers is not the same as a quantity left out.
  const misshapen = [item.availability, general].some(
    (value) => value !== undefined && value !== null && (typeof value !== "object" || Array.isArray(value)),
  );
  return {
    offer: part(offered),
    item: misshapen ? "unreadable" : part(at(general, "quantity")),
    beside: (["availabilityDistributions", "allocationByFormat"] as const).filter(
      (key) => (at(general, key) ?? null) !== null,
    ),
  };
}

type Progress = {
  resume?: ListingCheckpoint;
  save: (checkpoint: ListingCheckpoint) => Promise<void>;
  prior: readonly Assignment[];
  previousSkus: Record<string, string>;
  skus: Record<string, string>;
};

function variation(sku: string) {
  return createHash("sha256").update(sku).digest("hex");
}

export async function discoverEbayOffers(
  read: SetupRead,
  grant: EbayGrant,
  signal: AbortSignal,
  progress?: Progress,
): Promise<EbayOffer[]> {
  const unread = { items: 0, part: "", found: "" };
  try {
    return await readEveryOffer(read, grant, signal, progress, (part, found) => {
      if (!unread.items++) Object.assign(unread, { part, found: found.slice(0, 500) });
    });
  } catch (error) {
    if (error instanceof EbayAnswerStopped)
      console.warn("[channels] a seller's eBay offers could not be read", {
        part: error.part,
        found: error.found.slice(0, 500),
      });
    throw error;
  } finally {
    // Those listings are shown and held, but never linked.
    if (unread.items) console.warn("[channels] a condition on eBay could not be read", unread);
  }
}

async function readEveryOffer(
  read: SetupRead,
  grant: EbayGrant,
  signal: AbortSignal,
  progress: Progress | undefined,
  unread: (part: string, found: string) => void,
): Promise<EbayOffer[]> {
  const items = await pages(read, grant, signal, "/inventory_item", "inventoryItems");
  const census = variation(JSON.stringify(items));
  const resume = progress?.resume?.census === census ? progress.resume : undefined;
  const result = resume?.offers.slice() ?? [];
  const priorOffers = new Map(result.map((o) => [o.offerId, `${o.listingId}\u0000${o.variation}`]));
  const listingOffers = new Map(result.map((o) => [`${o.listingId}\u0000${o.variation}`, o.offerId]));
  const linked = new Set(progress?.prior.map((link) => link.variation));
  const skus = new Set<string>();
  const inventoryItems = items.reduce<{ sku: string; item: Record<string, unknown> }[]>((rows, item) => {
    const sku = text(item.sku, 50);
    if (!sku) incomplete("inventoryItems.sku", kind(item.sku));
    if (skus.has(sku)) incomplete("inventoryItems.sku", "given twice");
    skus.add(sku);
    if (progress) progress.skus[variation(sku)] = sku;
    rows.push({ sku, item });
    return rows;
  }, []);
  if (progress && !resume) await progress.save({ census, checked: 0, total: items.length, offers: [] });
  for (let offset = resume?.checked ?? 0; offset < items.length; offset += 4) {
    const batch = inventoryItems.slice(offset, offset + 4);
    const groups = await Promise.all(
      batch.map(async ({ item, sku }) => {
        signal.throwIfAborted();
        const url = "/offer?" + new URLSearchParams({ sku });
        const offers = await pages(read, grant, signal, url, "offers", !linked.has(variation(sku)));
        const product = record("product", item.product ?? {});
        const condition = descriptors(item, unread);
        return offers.flatMap((offer): EbayOffer[] => {
          if (offer.sku !== sku) incomplete("offers.sku", kind(offer.sku) + ", not the one asked for");
          if (offer.status === "UNPUBLISHED" && !offer.listing) return [];
          if (!offer.listing) incomplete("offers.listing", shape(offer));
          const listing = record("offers.listing", offer.listing);
          const listingId = identifier(listing.listingId);
          const offerId = identifier(offer.offerId);
          if (!listingId) incomplete("offers.listing.listingId", shape(listing));
          if (!offerId) incomplete("offers.offerId", kind(offer.offerId));
          const listingKey = `${listingId}\u0000${variation(sku)}`;
          // Repeated observations across passes collapse to one candidate. Reusing an
          // offer ID for another listing, or a listing for another offer, is malformed.
          const priorIdentity = priorOffers.get(offerId);
          const priorOffer = listingOffers.get(listingKey);
          if ((priorIdentity && priorIdentity !== listingKey) || (priorOffer && priorOffer !== offerId))
            incomplete("offers.listing.listingId", "one listing under two offers, or one offer for two listings");
          if (priorIdentity) return [];
          priorOffers.set(offerId, listingKey);
          listingOffers.set(listingKey, offerId);
          const price = record("offers.price", record("offers.pricingSummary", offer.pricingSummary ?? {}).price ?? {});
          const amount = text(price.value, 24);
          const quantity = shownQuantity(item, offer.availableQuantity);
          const unknown =
            quantity === null || quantity < 0 ? unknownQuantity(item, offer.availableQuantity) : undefined;
          const priceUsd = price.currency === "USD" && amount && /^\d+(?:\.\d{1,2})?$/u.test(amount) ? amount : null;
          const sold = listing.soldQuantity;
          // eBay sends a lot size for lots only, so none, zero and one are all a single item.
          const lot = offer.lotSize ?? 0;
          const ended =
            offer.status === "UNPUBLISHED" ||
            listing.listingStatus === "ENDED" ||
            listing.listingStatus === "EBAY_ENDED";
          const live =
            offer.status === "PUBLISHED" &&
            (listing.listingStatus === "ACTIVE" || (listing.listingStatus === "OUT_OF_STOCK" && quantity === 0));
          const blockers: EbayOfferBlocker[] = [];
          if (ended) blockers.push("ended");
          else if (!live) blockers.push("inactive");
          if (listing.listingOnHold === true) blockers.push("on-hold");
          if (offer.format !== "FIXED_PRICE") blockers.push("format");
          if (offer.marketplaceId !== "EBAY_US") blockers.push("marketplace");
          if (lot !== 0 && lot !== 1) blockers.push("lot");
          blockers.push(...condition.blockers);
          if (!priceUsd) blockers.push("price");
          if (unknown)
            blockers.push(unknown.offer === "absent" && unknown.item === "absent" ? "quantity-missing" : "quantity");
          else if (!quantity) blockers.push("sold-out");
          else if (condition.certificate && quantity !== 1) blockers.push("copies");
          return [
            {
              listingId,
              offerId,
              variation: variation(sku),
              title: text(product.title, 160),
              product: text(product.epid),
              location: text(offer.merchantLocationKey),
              quantity,
              priceUsd,
              condition: condition.conditionKey,
              certificate: condition.certificate,
              sold: Number.isSafeInteger(sold) && Number(sold) >= 0 ? Number(sold) : null,
              ...usable(blockers),
              ...(condition.undescribed ? { undescribed: true } : {}),
              ...(unknown ? { unknownQuantity: unknown } : {}),
              ...(ended ? { ended } : {}),
            },
          ];
        });
      }),
    );
    result.push(...groups.flat());
    if (result.length > maximumScanCandidates) incomplete("offers", "too many");
    await progress?.save({ census, checked: offset + batch.length, total: items.length, offers: result.slice() });
  }
  if (progress) await verifyMissingOffers(read, grant, signal, progress, result);
  signal.throwIfAborted();
  return result.sort((a, b) => (a.offerId < b.offerId ? -1 : 1));
}

// Offset paging can lose an active offer without changing the total. Confirm
// absence on its exact SKU, including for linked but not yet managed stock.
async function verifyMissingOffers(
  read: SetupRead,
  grant: EbayGrant,
  signal: AbortSignal,
  progress: Progress,
  offers: EbayOffer[],
) {
  const verified = new Set<string>();
  for (const link of progress.prior) {
    if (
      offers.some(
        (o) =>
          o.offerId === link.externalOfferId ||
          (o.listingId === link.externalListingId && o.variation === link.variation),
      )
    )
      continue;
    const sku = progress.previousSkus[link.variation] ?? progress.skus[link.variation];
    // Before SKU custody, links carried only a one-way variation hash. A
    // complete census can retire a legacy identity; a surviving one is
    // backfilled on commit. Never substitute another SKU for a known one.
    if (!sku) continue;
    if (variation(sku) !== link.variation) incomplete("sku", "not the linked one");
    if (verified.has(sku)) continue;
    const rows = await pages(read, grant, signal, "/offer?" + new URLSearchParams({ sku }), "offers");
    for (const row of rows) {
      if (row.sku !== sku) incomplete("offers.sku", kind(row.sku) + ", not the one asked for");
      if (row.status === "UNPUBLISHED" && !row.listing) continue;
      const listing = record("offers.listing", row.listing);
      const [offerId, listingId] = [identifier(row.offerId), identifier(listing.listingId)];
      if (!offers.some((o) => o.offerId === offerId && o.listingId === listingId && o.variation === link.variation))
        incomplete("offers", "a linked offer that the inventory left out");
    }
    verified.add(sku);
  }
}
