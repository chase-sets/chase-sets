import { createHash } from "node:crypto";
import { ebayHosts, type EbayGrant } from "../domain/configuration";
import { ebayCardConditionKey, ebayCertificate, identifyingCertificate } from "../domain/condition";
import { EbaySetupError } from "../domain/setup-material";
import {
  adoptionBatch,
  maximumLegacyPages,
  type EbayLegacyItem,
  type EbayLegacyListing,
  type LegacyProgress,
} from "../domain/legacy-listings";
import { readEbayProviderJson } from "./provider";
import { EbaySetupAuthenticationDenied } from "./setup-listing";

// A POST to a fixed eBay address. The status is returned so a caller can tell a
// refused request (nothing changed) from an answer it cannot rely on.
export type EbayPost = (
  url: string,
  accessToken: string,
  body: unknown,
  signal: AbortSignal,
) => Promise<{ status: number; body: unknown }>;

// The Listing API (GraphQL) reads listings from every origin; the Inventory API
// moves one. Both addresses are built here: provider-supplied links are never followed.
const listingSearchPath = "/graphql";
export const listingSearchUrl = ({ environment }: Pick<EbayGrant, "environment">) =>
  ebayHosts(environment).listings + listingSearchPath;
export const migrateUrl = ({ environment }: Pick<EbayGrant, "environment">) =>
  `${ebayHosts(environment).api}/sell/inventory/v1/bulk_migrate_listing`;
export const maximumLegacyListings = 5000;
const pageSize = 200;

const listingFields = `
  listingId
  marketplace
  listingOnHoldPolicies { __typename }
  listingTerms { listingFormat lotSize }
  sellerProduct {
    title
    itemCondition {
      conditionDescriptors {
        conditionDescriptor { conditionDescriptorId }
        conditionDescriptorValues { conditionDescriptorValueId }
        additionalInformation
      }
    }
  }
  items {
    sku
    itemSellerProduct { productIdentifiers { ebayProduct { productId } } }
    itemTerms {
      availability { quantityAvailable }
      pricingTerms { fixedPrice { original { value currency } } }
    }
  }`;
// The refusal types are selected by name only: SellerListingSearchInvalidPageCursorError
// has no errorCode field, and the census never needs the refusal's wording.
export const activeListingsQuery = `query ChaseSetsActiveListings($input: SellerActiveListingSearchInput) {
  sellerListingSearch {
    activeListings(input: $input) {
      __typename
      ... on SellerListings {
        listings {
          listingId
          listing {
            __typename
            ... on SingleSkuListing {${listingFields}
            }
            ... on VariationListing {${listingFields}
            }
          }
        }
        pagination { nextCursor totalElements }
      }
    }
  }
}`;

export async function postEbayJson(
  url: string,
  accessToken: string,
  body: unknown,
  signal: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, {
    method: "POST",
    signal,
    redirect: "error",
    cache: "no-store",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json",
      "Accept-Language": "en-US",
      "Content-Language": "en-US",
      // The Listing API requires the marketplace on every request.
      ...(new URL(url).pathname === listingSearchPath ? { "X-EBAY-C-MARKETPLACE-ID": "EBAY_US" } : {}),
    },
    body: JSON.stringify(body),
  });
  if (response.status === 401) {
    await response.body?.cancel();
    throw new EbaySetupAuthenticationDenied();
  }
  return {
    status: response.status,
    body: response.body ? await readEbayProviderJson(response, 1048576, true) : null,
  };
}

// A census that may simply be unfinished (a moving cursor, a busy server) is
// retried; an answer in a shape Chase Sets does not recognize is not, because
// the same request would read the same way again.
function incomplete(): never {
  throw new EbaySetupError("incomplete");
}
function unreadable(): never {
  throw new EbaySetupError("legacy-unreadable");
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) unreadable();
  return value as Record<string, unknown>;
}
// GraphQL answers exactly the fields the query selects. Any other key, or a
// missing one, is a schema Chase Sets has not read and nothing is inferred from it.
function fields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const row = record(value);
  const present = Object.keys(row);
  if (present.length !== keys.length || !keys.every((key) => Object.hasOwn(row, key))) unreadable();
  return row;
}
function nullable(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  return value === null ? null : fields(value, keys);
}
function text(value: unknown, limit: number) {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\u0000-\u001f]/u.test(value))
    unreadable();
  return value;
}
function optionalText(value: unknown, limit: number) {
  return value === null ? null : text(value, limit);
}
// A label in a move answer: absent or malformed reads as null, never as moved.
function label(value: unknown, limit: number) {
  return typeof value === "string" && value.trim() && value.length <= limit && !/[\u0000-\u001f]/u.test(value)
    ? value
    : null;
}
function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

// Trading card condition descriptors: grader 27501, grade 27502, certificate
// 27503, and 40001 for the condition of an ungraded card.
function grading(entries: unknown) {
  if (entries === null) unreadable();
  if (!Array.isArray(entries) || entries.length > 32) unreadable();
  const found = new Map<string, string | null>();
  for (const entry of entries) {
    const row = fields(entry, ["conditionDescriptor", "conditionDescriptorValues", "additionalInformation"]);
    const id = text(fields(row.conditionDescriptor, ["conditionDescriptorId"]).conditionDescriptorId, 16);
    if (found.has(id)) unreadable();
    const values = row.conditionDescriptorValues;
    if (values !== null && (!Array.isArray(values) || values.length > 32)) unreadable();
    const ids = (values ?? []).map((value) =>
      text(fields(value, ["conditionDescriptorValueId"]).conditionDescriptorValueId, 32),
    );
    const information = row.additionalInformation;
    if (information !== null && typeof information !== "string") unreadable();
    const value =
      id === "27503"
        ? information !== null &&
          information.trim() &&
          information.length <= 30 &&
          !/[\u0000-\u001f]/u.test(information)
          ? information
          : null
        : ids.length === 1
          ? ids[0]!
          : null;
    found.set(id, value);
  }
  const certificate = ebayCertificate(found.get("27503"));
  const parts = [found.get("27501"), found.get("27502"), certificate];
  const graded = parts.every((part) => !part)
    ? ("none" as const)
    : parts.every(Boolean) && identifyingCertificate(certificate)
      ? ("complete" as const)
      : ("partial" as const);
  found.delete("27503");
  // A descriptor without one readable value stays in the key, so it equals no stock.
  const condition = ebayCardConditionKey([...found].map(([id, value]) => [id, value ?? ""]));
  return { condition, certificate, graded };
}

// eBay's Decimal may serialize as a string or a number; anything else is unread.
function price(value: unknown) {
  const terms = fields(value, ["fixedPrice"]);
  const fixed = nullable(terms.fixedPrice, ["original"]);
  if (!fixed) return null;
  const original = fields(fixed.original, ["value", "currency"]);
  if (typeof original.value !== "number" && typeof original.value !== "string") unreadable();
  if (typeof original.currency !== "string") unreadable();
  const amount = String(original.value);
  return original.currency === "USD" && /^\d+(?:\.\d{1,2})?$/u.test(amount) ? amount : null;
}

const listingKeys = [
  "__typename",
  "listingId",
  "marketplace",
  "listingOnHoldPolicies",
  "listingTerms",
  "sellerProduct",
  "items",
];

function parseListing(value: unknown): EbayLegacyListing {
  const reference = fields(value, ["listingId", "listing"]);
  const listingId = text(reference.listingId, 64);
  // Another ListingV2 member, or a listing eBay could not resolve, is not read as absent.
  const listing = fields(reference.listing, listingKeys);
  if (
    (listing.__typename !== "SingleSkuListing" && listing.__typename !== "VariationListing") ||
    listing.listingId !== listingId ||
    !Array.isArray(listing.items) ||
    !listing.items.length ||
    listing.items.length > 250
  )
    unreadable();
  const hold = listing.listingOnHoldPolicies;
  if (hold !== null) fields(hold, ["__typename"]);
  const terms = fields(listing.listingTerms, ["listingFormat", "lotSize"]);
  const product = fields(listing.sellerProduct, ["title", "itemCondition"]);
  const condition = nullable(product.itemCondition, ["conditionDescriptors"]);
  const graded = condition
    ? grading(condition.conditionDescriptors)
    : { condition: null, certificate: null, graded: "none" as const };
  const title = product.title;
  if (title !== null && typeof title !== "string") unreadable();
  const single = listing.items.length === 1;
  const items = listing.items.map((entry): EbayLegacyItem => {
    const item = fields(entry, ["sku", "itemSellerProduct", "itemTerms"]);
    if (item.sku !== null && (typeof item.sku !== "string" || item.sku.length > 1024)) unreadable();
    const sku = typeof item.sku === "string" && item.sku.trim() ? item.sku : null;
    const identifiers = nullable(nullable(item.itemSellerProduct, ["productIdentifiers"])?.productIdentifiers ?? null, [
      "ebayProduct",
    ]);
    const ebayProduct = nullable(identifiers?.ebayProduct ?? null, ["productId"]);
    const itemTerms = fields(item.itemTerms, ["availability", "pricingTerms"]);
    const available = fields(itemTerms.availability, ["quantityAvailable"]).quantityAvailable;
    if (available !== null && count(available) === null) unreadable();
    return {
      variation: sku && hash(sku),
      product: ebayProduct && text(ebayProduct.productId, 64),
      quantity: available as number | null,
      priceUsd: price(itemTerms.pricingTerms),
      // A slab's descriptors describe one card, never every variation.
      condition: single ? graded.condition : null,
      certificate: single ? graded.certificate : null,
      graded: single ? graded.graded : "none",
    };
  });
  return {
    listingId,
    title:
      title === null
        ? null
        : title
            .replace(/[\u0000-\u001f]/gu, " ")
            .trim()
            .slice(0, 160) || null,
    format: text(terms.listingFormat, 32),
    marketplace: text(listing.marketplace, 32),
    onHold: hold !== null,
    lotSize: terms.lotSize === null ? null : (count(terms.lotSize) ?? unreadable()),
    items,
  };
}

type Progress = {
  resume?: LegacyProgress;
  save: (progress: LegacyProgress) => Promise<void>;
  // Takes one call from the check's reservation before each request; false
  // means the reservation is spent and the census stops without a request.
  spend?: () => Promise<boolean>;
};

// Every active listing the seller has, whatever made it. A census only counts
// when every page agrees on the total and none is short: a listing that slips
// between pages must never look absent.
export async function discoverLegacyListings(
  post: EbayPost,
  grant: EbayGrant,
  signal: AbortSignal,
  progress?: Progress,
): Promise<EbayLegacyListing[]> {
  let state: LegacyProgress = progress?.resume ?? { cursor: null, page: 0, total: null, done: false, listings: [] };
  const seen = new Map(state.listings.map((listing) => [listing.listingId, JSON.stringify(listing)]));
  while (!state.done) {
    signal.throwIfAborted();
    if (state.page >= maximumLegacyPages) incomplete();
    const input =
      state.page === 0
        ? { pagination: { maxPageSize: pageSize } }
        : { pagination: { pageCursor: state.cursor, pageIndex: state.page } };
    if (progress?.spend && !(await progress.spend())) throw new EbaySetupError("census-deferred");
    const response = await post(
      listingSearchUrl(grant),
      grant.accessToken,
      { query: activeListingsQuery, variables: { input } },
      signal,
    );
    if (response.status === 429 || response.status >= 500) incomplete();
    if (response.status !== 200) unreadable();
    const body = record(response.body);
    // GraphQL reports refusals, including rate limits, as errors beside the data.
    if (Object.hasOwn(body, "errors")) unreadable();
    if (!Object.keys(body).every((key) => key === "data" || key === "extensions")) unreadable();
    const search = fields(fields(body.data, ["sellerListingSearch"]).sellerListingSearch, ["activeListings"]);
    const result = record(search.activeListings);
    if (result.__typename === "SellerListingSearchInvalidPageCursorError") {
      fields(result, ["__typename"]);
      if (state.page === 0) unreadable();
      // An expired cursor starts the census again; it never skips ahead.
      await progress?.save({ cursor: null, page: 0, total: null, done: false, listings: [] });
      incomplete();
    }
    fields(result, ["__typename", "listings", "pagination"]);
    if (result.__typename !== "SellerListings") unreadable();
    const page = result.listings ?? [];
    if (!Array.isArray(page) || page.length > pageSize) unreadable();
    const listings = state.listings.slice();
    if (result.pagination === null) {
      // eBay omits pagination only when the seller has no active listings.
      if (page.length || state.page > 0) incomplete();
      state = { cursor: null, page: 1, total: 0, done: true, listings };
    } else {
      const pagination = fields(result.pagination, ["nextCursor", "totalElements"]);
      // A null total means eBay does not know it, which is not a census.
      const total = count(pagination.totalElements) ?? unreadable();
      const next = optionalText(pagination.nextCursor, 2048);
      if (total > maximumLegacyListings || (state.total !== null && total !== state.total)) incomplete();
      for (const entry of page) {
        const listing = parseListing(entry);
        const shape = JSON.stringify(listing);
        const earlier = seen.get(listing.listingId);
        if (earlier !== undefined) {
          // An exact repeat on a later page collapses; a changed one is not a census.
          if (earlier !== shape) incomplete();
          continue;
        }
        seen.set(listing.listingId, shape);
        listings.push(listing);
      }
      if (listings.length > total) incomplete();
      if (next === null ? listings.length !== total : !page.length || listings.length >= total) incomplete();
      state = { cursor: next, page: state.page + 1, total, done: next === null, listings };
    }
    await progress?.save(state);
  }
  signal.throwIfAborted();
  return state.listings.slice().sort((a, b) => (a.listingId < b.listingId ? -1 : 1));
}

export type AdoptionOutcome = { moved: string[]; refused: { listingId: string; errorId: number | null }[] };

function errorId(value: unknown) {
  if (!Array.isArray(value) || !value.length) return null;
  const first = value[0];
  return first && typeof first === "object" ? count(Reflect.get(first, "errorId")) : null;
}

// Moves the seller's chosen listings into the Inventory API, five per request.
// A refused request changed nothing. Anything else (a network failure, a server
// error or an answer that does not account for every listing) may have moved
// some of them, so it is never retried: the next check shows what moved.
export async function migrateEbayListings(
  post: EbayPost,
  grant: EbayGrant,
  listingIds: readonly string[],
  signal: AbortSignal,
): Promise<AdoptionOutcome> {
  const outcome: AdoptionOutcome = { moved: [], refused: [] };
  for (let offset = 0; offset < listingIds.length; offset += adoptionBatch) {
    const batch = listingIds.slice(offset, offset + adoptionBatch);
    let response: { status: number; body: unknown };
    try {
      const body = { requests: batch.map((listingId) => ({ listingId })) };
      response = await post(migrateUrl(grant), grant.accessToken, body, signal);
    } catch {
      throw new EbaySetupError("adoption-uncertain");
    }
    if (response.status === 429) {
      // Rate limited before any move: leave the rest for the seller to retry.
      for (const listingId of listingIds.slice(offset)) outcome.refused.push({ listingId, errorId: null });
      break;
    }
    if (response.status >= 400 && response.status < 500) {
      const id =
        response.body && typeof response.body === "object" ? errorId(Reflect.get(response.body, "errors")) : null;
      for (const listingId of batch) outcome.refused.push({ listingId, errorId: id });
      continue;
    }
    if (response.status !== 200 && response.status !== 207) throw new EbaySetupError("adoption-uncertain");
    try {
      const responses = record(response.body).responses;
      if (!Array.isArray(responses) || responses.length !== batch.length) incomplete();
      const answered = new Set<string>();
      for (const entry of responses) {
        const row = record(entry);
        const listingId = label(row.listingId, 64);
        if (!listingId || !batch.includes(listingId) || answered.has(listingId)) incomplete();
        answered.add(listingId);
        const status = count(row.statusCode);
        if (status === 200) {
          const items = row.inventoryItems;
          if (!Array.isArray(items) || !items.some((item) => label(record(item).offerId, 64))) incomplete();
          outcome.moved.push(listingId);
        } else if (status !== null && status >= 400 && status < 500)
          outcome.refused.push({ listingId, errorId: errorId(row.errors) });
        else incomplete();
      }
    } catch {
      throw new EbaySetupError("adoption-uncertain");
    }
  }
  return outcome;
}
