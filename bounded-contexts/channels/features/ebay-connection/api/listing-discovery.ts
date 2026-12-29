import { createHash } from "node:crypto";
import { ebayHosts, type EbayGrant } from "../domain/configuration";
import { EbaySetupError } from "../domain/setup-material";
import { ebayCertificate, ebayConditionKey, identifyingCertificate } from "../domain/condition";
import type { Assignment, EbayOffer, ListingCheckpoint } from "../domain/listing-matches";
import type { SetupRead } from "./setup-listing";

const pageSize = 100;
// Total safety cap across all resumable provider passes. Each pass still uses
// the existing 100-row pages and caller deadline.
export const maximumScanCandidates = 5000;
function incomplete(): never {
  throw new EbaySetupError("incomplete");
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) incomplete();
  return value as Record<string, unknown>;
}
function text(value: unknown, limit = 128) {
  return typeof value === "string" && value.trim() && value.length <= limit && !/[\u0000-\u001f]/u.test(value)
    ? value
    : null;
}

// A partial page must never make an offer (or a second copy of a slab) disappear.
// Only request addresses we constructed, never follow provider-supplied links.
async function pages(
  read: SetupRead,
  grant: EbayGrant,
  signal: AbortSignal,
  path: string,
  key: "offers" | "inventoryItems",
) {
  const inventory = `${ebayHosts(grant.environment).api}/sell/inventory/v1`;
  const rows: Record<string, unknown>[] = [];
  const seen = new Map<string, string>();
  let received = 0;
  let total: number | undefined;
  do {
    signal.throwIfAborted();
    const url = inventory + path + (path.includes("?") ? "&" : "?") + "limit=100&offset=" + received;
    const body = record(await read(url, grant.accessToken, signal));
    const page = body[key] === undefined && body.total === 0 ? [] : body[key];
    if (
      !Array.isArray(page) ||
      !Number.isSafeInteger(body.total) ||
      Number(body.total) < 0 ||
      Number(body.total) > maximumScanCandidates ||
      (total !== undefined && body.total !== total) ||
      (body.offset !== undefined && body.offset !== received) ||
      (body.size !== undefined && body.size !== page.length) ||
      page.length > pageSize
    )
      incomplete();
    total = Number(body.total);
    const pageRows = page.map(record);
    const kept: Record<string, unknown>[] = [];
    if (key === "offers") {
      const pageSeen = new Set<string>();
      for (const row of pageRows) {
        const offerId = text(row.offerId);
        const listingId = text(record(row.listing ?? {}).listingId);
        const identity = offerId ?? (listingId ? `listing:${listingId}` : null);
        const shape = offerId && listingId ? `${offerId}\u0000${listingId}` : identity;
        if (identity && pageSeen.has(identity)) incomplete();
        if (identity) {
          pageSeen.add(identity);
          if (seen.has(identity) && seen.get(identity) !== shape) incomplete();
          // An exact repeat from an earlier page collapses to the first observation.
          if (seen.has(identity)) continue;
          seen.set(identity, shape ?? identity);
        }
        kept.push(row);
      }
    } else kept.push(...pageRows);
    received += pageRows.length;
    rows.push(...kept);
    if (
      received > total ||
      (received === total && body.next) ||
      (received < total && (!body.next || page.length !== pageSize))
    )
      incomplete();
  } while (received < total);
  return rows;
}

function descriptors(item: Record<string, unknown>) {
  const entries = item.conditionDescriptors ?? [];
  if (!Array.isArray(entries)) incomplete();
  const descriptors = new Map<string, string>();
  for (const entry of entries) {
    const row = record(entry);
    const id = text(row.name);
    const value =
      id === "27503"
        ? text(row.additionalInfo, 30)
        : Array.isArray(row.values) && row.values.length === 1
          ? text(row.values[0])
          : null;
    if (!id || !value || descriptors.has(id)) incomplete();
    descriptors.set(id, value);
  }
  const grader = descriptors.get("27501");
  const grade = descriptors.get("27502");
  const certificate = ebayCertificate(descriptors.get("27503"));
  descriptors.delete("27503");
  const condition = text(item.condition);
  return {
    certificate,
    // eBay's descriptor IDs, not translated labels.
    conditionKey: condition && ebayConditionKey({ condition, descriptors: [...descriptors] }),
    complete: !(grade || grader || certificate) || Boolean(grade && grader && identifyingCertificate(certificate)),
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
  const items = await pages(read, grant, signal, "/inventory_item", "inventoryItems");
  const census = variation(JSON.stringify(items));
  const resume = progress?.resume?.census === census ? progress.resume : undefined;
  const result = resume?.offers.slice() ?? [];
  const priorOffers = new Map(result.map((o) => [o.offerId, `${o.listingId}\u0000${o.variation}`]));
  const listingOffers = new Map(result.map((o) => [`${o.listingId}\u0000${o.variation}`, o.offerId]));
  const skus = new Set<string>();
  const inventoryItems = items.reduce<{ sku: string; item: Record<string, unknown> }[]>((rows, item) => {
    const sku = text(item.sku, 50);
    if (!sku) incomplete();
    if (skus.has(sku)) incomplete();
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
        const offers = await pages(read, grant, signal, url, "offers");
        const product = record(item.product ?? {});
        const condition = descriptors(item);
        return offers.flatMap((offer): EbayOffer[] => {
          if (offer.sku !== sku) incomplete();
          if (offer.status === "UNPUBLISHED" && !offer.listing) return [];
          const listing = record(offer.listing);
          const listingId = text(listing.listingId);
          const offerId = text(offer.offerId);
          if (!listingId || !offerId) incomplete();
          const listingKey = `${listingId}\u0000${variation(sku)}`;
          // Repeated observations across passes collapse to one candidate. Reusing an
          // offer ID for another listing, or a listing for another offer, is malformed.
          const priorIdentity = priorOffers.get(offerId);
          const priorOffer = listingOffers.get(listingKey);
          if ((priorIdentity && priorIdentity !== listingKey) || (priorOffer && priorOffer !== offerId)) incomplete();
          if (priorIdentity) return [];
          priorOffers.set(offerId, listingKey);
          listingOffers.set(listingKey, offerId);
          const price = record(record(offer.pricingSummary ?? {}).price ?? {});
          const amount = text(price.value, 24);
          const quantity = Number.isSafeInteger(offer.availableQuantity) ? Number(offer.availableQuantity) : null;
          const priceUsd = price.currency === "USD" && amount && /^\d+(?:\.\d{1,2})?$/u.test(amount) ? amount : null;
          const sold = listing.soldQuantity;
          const sellable =
            offer.status === "PUBLISHED" &&
            listing.listingOnHold !== true &&
            offer.format === "FIXED_PRICE" &&
            offer.marketplaceId === "EBAY_US" &&
            (offer.lotSize === undefined || offer.lotSize === 1) &&
            condition.complete &&
            Boolean(priceUsd);
          const ended =
            offer.status === "UNPUBLISHED" ||
            listing.listingStatus === "ENDED" ||
            listing.listingStatus === "EBAY_ENDED";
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
              soldOut:
                sellable &&
                quantity === 0 &&
                (listing.listingStatus === "ACTIVE" || listing.listingStatus === "OUT_OF_STOCK"),
              supported:
                sellable &&
                listing.listingStatus === "ACTIVE" &&
                quantity !== null &&
                quantity > 0 &&
                (!condition.certificate || quantity === 1),
              ...(ended ? { ended } : {}),
            },
          ];
        });
      }),
    );
    result.push(...groups.flat());
    if (result.length > maximumScanCandidates) incomplete();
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
    if (variation(sku) !== link.variation) incomplete();
    if (verified.has(sku)) continue;
    const rows = await pages(read, grant, signal, "/offer?" + new URLSearchParams({ sku }), "offers");
    for (const row of rows) {
      if (row.sku !== sku) incomplete();
      if (row.status === "UNPUBLISHED" && !row.listing) continue;
      const listing = record(row.listing);
      if (
        !offers.some(
          (o) => o.offerId === row.offerId && o.listingId === listing.listingId && o.variation === link.variation,
        )
      )
        incomplete();
    }
    verified.add(sku);
  }
}
