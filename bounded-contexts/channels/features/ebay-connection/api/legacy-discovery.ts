import { createHash } from "node:crypto";
import { EbaySetupError } from "../domain/setup-material";
import {
  adoptionBatch,
  type EbayLegacyItem,
  type EbayLegacyListing,
  type LegacyProgress,
} from "../domain/legacy-listings";
import { readEbayProviderJson } from "./provider";
import { EbaySetupAuthenticationDenied } from "./setup-listing";

// A POST to a fixed eBay address. The status is returned so a caller can tell a
// refused request (nothing changed) from an answer it cannot trust.
export type EbayPost = (
  url: string,
  accessToken: string,
  body: unknown,
  signal: AbortSignal,
) => Promise<{ status: number; body: unknown }>;

// The Listing API (GraphQL) reads listings from every origin; the Inventory API
// moves one. Both addresses are fixed: provider-supplied links are never followed.
export const listingSearchUrl = "https://graphqlapi.sandbox.ebay.com/graphql";
export const migrateUrl = "https://api.sandbox.ebay.com/sell/inventory/v1/bulk_migrate_listing";
export const maximumLegacyListings = 5000;
const pageSize = 200;
const maximumPages = 100;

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
      ... on SellerListingSearchInvalidInput { errorCode }
      ... on SellerListingSearchInvalidPageCursorError { errorCode }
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

function incomplete(): never {
  throw new EbaySetupError("incomplete");
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) incomplete();
  return value as Record<string, unknown>;
}
// GraphQL answers null for a field it has no value for.
function optional(value: unknown): Record<string, unknown> {
  return value === null || value === undefined ? {} : record(value);
}
function text(value: unknown, limit = 128) {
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

// Trading card condition descriptors: grader 27501, grade 27502, certificate 27503.
function grading(entries: unknown) {
  if (entries === null || entries === undefined) return { certificate: null, graded: "none" as const };
  if (!Array.isArray(entries)) incomplete();
  const found = new Map<string, string | null>();
  for (const entry of entries) {
    const row = record(entry);
    const id = text(optional(row.conditionDescriptor).conditionDescriptorId, 16);
    if (!id || found.has(id)) incomplete();
    const values = row.conditionDescriptorValues;
    const value =
      id === "27503"
        ? text(row.additionalInformation, 30)
        : Array.isArray(values) && values.length === 1
          ? text(record(values[0]).conditionDescriptorValueId, 32)
          : null;
    found.set(id, value);
  }
  const certificate =
    found.get("27503")?.normalize("NFKC").toUpperCase().replace(/\s/gu, "").replace(/^#/u, "") ?? null;
  const parts = [found.get("27501"), found.get("27502"), certificate];
  const graded = parts.every((part) => !part)
    ? ("none" as const)
    : parts.every(Boolean) && /[1-9]/u.test(certificate!)
      ? ("complete" as const)
      : ("partial" as const);
  return { certificate: certificate || null, graded };
}

function price(value: unknown) {
  const original = optional(optional(optional(value).fixedPrice).original);
  const amount = typeof original.value === "number" ? String(original.value) : text(original.value, 24);
  return original.currency === "USD" && amount && /^\d+(?:\.\d{1,2})?$/u.test(amount) ? amount : null;
}

function parseListing(value: unknown): EbayLegacyListing {
  const reference = record(value);
  const listingId = text(reference.listingId, 64);
  const listing = record(reference.listing);
  if (
    !listingId ||
    (listing.__typename !== "SingleSkuListing" && listing.__typename !== "VariationListing") ||
    listing.listingId !== listingId ||
    !Array.isArray(listing.items) ||
    !listing.items.length ||
    listing.items.length > 250
  )
    incomplete();
  const terms = optional(listing.listingTerms);
  const product = optional(listing.sellerProduct);
  const condition = grading(optional(product.itemCondition).conditionDescriptors);
  const single = listing.items.length === 1;
  const items = listing.items.map((entry): EbayLegacyItem => {
    const item = record(entry);
    if (item.sku !== null && item.sku !== undefined && (typeof item.sku !== "string" || item.sku.length > 1024))
      incomplete();
    const sku = typeof item.sku === "string" && item.sku.trim() ? item.sku : null;
    const itemTerms = optional(item.itemTerms);
    return {
      variation: sku && hash(sku),
      product: text(optional(optional(optional(item.itemSellerProduct).productIdentifiers).ebayProduct).productId, 64),
      quantity: count(optional(itemTerms.availability).quantityAvailable),
      priceUsd: price(itemTerms.pricingTerms),
      // A slab's descriptors describe one card, never every variation.
      certificate: single ? condition.certificate : null,
      graded: single ? condition.graded : "none",
    };
  });
  return {
    listingId,
    title: text(product.title, 160),
    format: text(terms.listingFormat, 32),
    marketplace: text(listing.marketplace, 32),
    onHold: listing.listingOnHoldPolicies !== null && listing.listingOnHoldPolicies !== undefined,
    lotSize: terms.lotSize === null || terms.lotSize === undefined ? null : (count(terms.lotSize) ?? incomplete()),
    items,
  };
}

type Progress = { resume?: LegacyProgress; save: (progress: LegacyProgress) => Promise<void> };

// Every active listing the seller has, whatever made it. A census only counts
// when every page agrees on the total and none is short: a listing that slips
// between pages must never look absent.
export async function discoverLegacyListings(
  post: EbayPost,
  token: string,
  signal: AbortSignal,
  progress?: Progress,
): Promise<EbayLegacyListing[]> {
  let state: LegacyProgress = progress?.resume ?? { cursor: null, page: 0, total: null, done: false, listings: [] };
  const seen = new Map(state.listings.map((listing) => [listing.listingId, JSON.stringify(listing)]));
  while (!state.done) {
    signal.throwIfAborted();
    if (state.page >= maximumPages) incomplete();
    const input =
      state.page === 0
        ? { pagination: { maxPageSize: pageSize } }
        : { pagination: { pageCursor: state.cursor, pageIndex: state.page } };
    const response = await post(listingSearchUrl, token, { query: activeListingsQuery, variables: { input } }, signal);
    if (response.status !== 200) incomplete();
    const body = record(response.body);
    if (body.errors !== undefined) incomplete();
    const result = record(record(record(body.data).sellerListingSearch).activeListings);
    if (result.__typename === "SellerListingSearchInvalidPageCursorError" && state.page > 0) {
      // An expired cursor starts the census again; it never skips ahead.
      await progress?.save({ cursor: null, page: 0, total: null, done: false, listings: [] });
      incomplete();
    }
    if (result.__typename !== "SellerListings") incomplete();
    const page = result.listings ?? [];
    if (!Array.isArray(page) || page.length > pageSize) incomplete();
    const listings = state.listings.slice();
    if (result.pagination === null || result.pagination === undefined) {
      // eBay omits pagination only when the seller has no active listings.
      if (page.length || state.page > 0) incomplete();
      state = { cursor: null, page: 1, total: 0, done: true, listings };
    } else {
      const pagination = record(result.pagination);
      const total = count(pagination.totalElements);
      const next =
        pagination.nextCursor === null || pagination.nextCursor === undefined
          ? null
          : (text(pagination.nextCursor, 2048) ?? incomplete());
      if (total === null || total > maximumLegacyListings || (state.total !== null && total !== state.total))
        incomplete();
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
  token: string,
  listingIds: readonly string[],
  signal: AbortSignal,
): Promise<AdoptionOutcome> {
  const outcome: AdoptionOutcome = { moved: [], refused: [] };
  for (let offset = 0; offset < listingIds.length; offset += adoptionBatch) {
    const batch = listingIds.slice(offset, offset + adoptionBatch);
    let response: { status: number; body: unknown };
    try {
      response = await post(migrateUrl, token, { requests: batch.map((listingId) => ({ listingId })) }, signal);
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
        const listingId = text(row.listingId, 64);
        if (!listingId || !batch.includes(listingId) || answered.has(listingId)) incomplete();
        answered.add(listingId);
        const status = count(row.statusCode);
        if (status === 200) {
          const items = row.inventoryItems;
          if (!Array.isArray(items) || !items.some((item) => text(record(item).offerId, 64))) incomplete();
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
