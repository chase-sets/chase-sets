import { createHash } from "node:crypto";
import { EbaySetupError } from "../domain/setup-material";
import type { EbayOffer } from "../domain/listing-matches";
import type { SetupRead } from "./setup-listing";

const inventory = "https://api.sandbox.ebay.com/sell/inventory/v1";
const pageSize = 100;
const maximumOffers = 1000;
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
  token: string,
  signal: AbortSignal,
  path: string,
  key: "offers" | "inventoryItems",
) {
  const rows: Record<string, unknown>[] = [];
  let total: number | undefined;
  do {
    signal.throwIfAborted();
    const url = inventory + path + (path.includes("?") ? "&" : "?") + "limit=100&offset=" + rows.length;
    const body = record(await read(url, token, signal));
    const page = body[key] ?? (body.total === 0 ? [] : null);
    if (
      !Array.isArray(page) ||
      !Number.isSafeInteger(body.total) ||
      Number(body.total) < 0 ||
      Number(body.total) > maximumOffers ||
      (total !== undefined && body.total !== total) ||
      (body.offset !== undefined && body.offset !== rows.length) ||
      (body.size !== undefined && body.size !== page.length) ||
      page.length > pageSize
    )
      incomplete();
    total = Number(body.total);
    rows.push(...page.map(record));
    if (
      rows.length > total ||
      (rows.length === total && body.next) ||
      (rows.length < total && (!body.next || !page.length))
    )
      incomplete();
  } while (rows.length < total);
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
  const certificate =
    descriptors.get("27503")?.normalize("NFKC").toUpperCase().replace(/\s/gu, "").replace(/^#/u, "") ?? null;
  descriptors.delete("27503");
  const condition = text(item.condition);
  return {
    certificate,
    // Catalog condition mappings include the provider's descriptor IDs, not translated labels.
    conditionKey:
      condition && (descriptors.size === 0 ? condition : JSON.stringify([condition, ...[...descriptors].sort()])),
    complete:
      !(grade || grader || certificate) || Boolean(grade && grader && certificate && /[1-9]/u.test(certificate)),
  };
}

export async function discoverEbayOffers(read: SetupRead, token: string, signal: AbortSignal): Promise<EbayOffer[]> {
  const items = await pages(read, token, signal, "/inventory_item", "inventoryItems");
  const result: EbayOffer[] = [];
  const skus = new Set<string>();
  const offerIds = new Set<string>();
  // Keep this interactive read bounded, including the SKU fan-out.
  for (let offset = 0; offset < items.length; offset += 4) {
    const groups = await Promise.all(
      items.slice(offset, offset + 4).map(async (item) => {
        const sku = text(item.sku, 50);
        if (!sku || skus.has(sku)) incomplete();
        skus.add(sku);
        signal.throwIfAborted();
        const url = "/offer?" + new URLSearchParams({ sku });
        const offers = await pages(read, token, signal, url, "offers");
        const product = record(item.product ?? {});
        const condition = descriptors(item);
        return offers.flatMap((offer): EbayOffer[] => {
          if (offer.sku !== sku) incomplete();
          if (offer.status === "UNPUBLISHED" && !offer.listing) return [];
          const listing = record(offer.listing);
          const listingId = text(listing.listingId);
          const offerId = text(offer.offerId);
          if (!listingId || !offerId || offerIds.has(offerId)) incomplete();
          offerIds.add(offerId);
          const price = record(record(offer.pricingSummary ?? {}).price ?? {});
          const amount = text(price.value, 24);
          const quantity = Number.isSafeInteger(offer.availableQuantity) ? Number(offer.availableQuantity) : null;
          const priceUsd = price.currency === "USD" && amount && /^\d+(?:\.\d{1,2})?$/u.test(amount) ? amount : null;
          return [
            {
              listingId,
              offerId,
              variation: createHash("sha256").update(sku).digest("hex"),
              title: text(product.title, 160),
              product: text(product.epid),
              location: text(offer.merchantLocationKey),
              quantity,
              priceUsd,
              condition: condition.conditionKey,
              certificate: condition.certificate,
              supported:
                offer.status === "PUBLISHED" &&
                listing.listingStatus === "ACTIVE" &&
                listing.listingOnHold !== true &&
                offer.format === "FIXED_PRICE" &&
                offer.marketplaceId === "EBAY_US" &&
                (offer.lotSize === undefined || offer.lotSize === 1) &&
                condition.complete &&
                Boolean(priceUsd) &&
                quantity !== null &&
                quantity > 0 &&
                (!condition.certificate || quantity === 1),
            },
          ];
        });
      }),
    );
    result.push(...groups.flat());
    if (result.length > maximumOffers) incomplete();
  }
  return result.sort((a, b) => (a.offerId < b.offerId ? -1 : 1));
}
