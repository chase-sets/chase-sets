import { createHash } from "node:crypto";
import { ebayHosts, type EbayGrant } from "../domain/configuration";
import { ebayCardConditionKey, ebayCertificate, identifyingCertificate } from "../domain/condition";
import { EbaySetupError } from "../domain/setup-material";
import {
  maximumLegacyPages,
  type EbayLegacyItem,
  type EbayLegacyListing,
  type LegacyProgress,
} from "../domain/legacy-listings";
import type { MoveAnswer } from "../domain/listing-move";
import { readEbayProviderJson } from "./provider";
import {
  EbayAnswerRefused,
  EbayAnswerStopped,
  errorNumbers,
  failed,
  identifier,
  kind,
  named,
  shape,
} from "./provider-answers";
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
// Checked against https://developer.ebay.com/develop/api/spec/listing.graphqls. A GraphQL
// server answers a query its schema does not allow with errors and no data. What eBay refuses
// is asked for by type name only: the census never needs the wording.
export const activeListingsQuery = `query ChaseSetsActiveListings($input: SellerActiveListingSearchInput) {
  sellerListingSearch {
    activeListings(searchInput: $input) {
      __typename
      ... on SellerListingSearchInvalidInput {
        validationErrors { __typename }
      }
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
  try {
    return {
      status: response.status,
      body: response.body ? await readEbayProviderJson(response, 1048576, true) : null,
    };
  } catch {
    throw new EbayAnswerRefused("invalid-provider-response", response.status, []);
  }
}

// A census that may simply be unfinished (a moving cursor, a busy server) is
// retried; an answer in a shape Chase Sets does not recognize is not, because
// the same request would read the same way again. Both say which part of the answer
// stopped it, in words that never hold a seller's values.
function incomplete(part: string, found: string): never {
  throw new EbayAnswerStopped("incomplete", part, found);
}
function unreadable(part: string, value: unknown): never {
  throw new EbayAnswerStopped("legacy-unreadable", part, kind(value));
}
function misshapen(part: string, found: string): never {
  throw new EbayAnswerStopped("legacy-unreadable", part, found);
}
// What eBay refused: its codes, and where in the query. Its wording may quote the seller.
function refusals(body: unknown) {
  const errors = body && typeof body === "object" ? Reflect.get(body, "errors") : null;
  if (!Array.isArray(errors)) return "no errors named";
  return errors
    .slice(0, 5)
    .map((error) => {
      const row = (error && typeof error === "object" ? error : {}) as Record<string, unknown>;
      const extensions = (row.extensions && typeof row.extensions === "object" ? row.extensions : {}) as object;
      const codes = ["code", "errorCode", "classification", "category"]
        .map((key) => Reflect.get(extensions, key))
        .filter((code) => typeof code === "string")
        .map(named);
      const id = count(row.errorId) ?? count(Reflect.get(extensions, "errorId"));
      const path = Array.isArray(row.path) ? row.path.slice(0, 12).map((step) => count(step) ?? named(step)) : [];
      const [place] = Array.isArray(row.locations) ? row.locations : [];
      const line = place && typeof place === "object" ? count(Reflect.get(place, "line")) : null;
      return [...codes, ...(id === null ? [] : [id]), path.join("."), line === null ? "" : "line " + line]
        .filter((word) => word !== "")
        .join(" ");
    })
    .join("; ");
}
function record(part: string, value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) unreadable(part, value);
  return value as Record<string, unknown>;
}
// GraphQL answers exactly the fields the query selects. Any other key, or a
// missing one, is a schema Chase Sets has not read and nothing is inferred from it.
function fields(part: string, value: unknown, keys: readonly string[]): Record<string, unknown> {
  const row = record(part, value);
  const missing = keys.filter((key) => !Object.hasOwn(row, key));
  const other = Object.keys(row).filter((key) => !keys.includes(key));
  if (missing.length || other.length) misshapen(part, `without [${missing}], with [${other.slice(0, 10).map(named)}]`);
  return row;
}
function nullable(part: string, value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  return value === null ? null : fields(part, value, keys);
}
function text(part: string, value: unknown, limit: number) {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\u0000-\u001f]/u.test(value))
    unreadable(part, value);
  return value;
}
function optionalText(part: string, value: unknown, limit: number) {
  return value === null ? null : text(part, value, limit);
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
  if (!Array.isArray(entries) || entries.length > 32) unreadable("conditionDescriptors", entries);
  const found = new Map<string, string | null>();
  for (const entry of entries) {
    const row = fields("conditionDescriptors", entry, [
      "conditionDescriptor",
      "conditionDescriptorValues",
      "additionalInformation",
    ]);
    const descriptor = fields("conditionDescriptor", row.conditionDescriptor, ["conditionDescriptorId"]);
    const id = text("conditionDescriptorId", descriptor.conditionDescriptorId, 16);
    if (found.has(id)) misshapen("conditionDescriptorId", "given twice");
    const values = row.conditionDescriptorValues;
    if (values !== null && (!Array.isArray(values) || values.length > 32))
      unreadable("conditionDescriptorValues", values);
    const ids = (values ?? []).map((value) =>
      text(
        "conditionDescriptorValueId",
        fields("conditionDescriptorValues", value, ["conditionDescriptorValueId"]).conditionDescriptorValueId,
        32,
      ),
    );
    const information = row.additionalInformation;
    if (information !== null && typeof information !== "string") unreadable("additionalInformation", information);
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
  const terms = fields("pricingTerms", value, ["fixedPrice"]);
  const fixed = nullable("fixedPrice", terms.fixedPrice, ["original"]);
  if (!fixed) return null;
  const original = fields("fixedPrice.original", fixed.original, ["value", "currency"]);
  if (typeof original.value !== "number" && typeof original.value !== "string")
    unreadable("fixedPrice.original.value", original.value);
  if (typeof original.currency !== "string") unreadable("fixedPrice.original.currency", original.currency);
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
  const reference = fields("listings", value, ["listingId", "listing"]);
  const listingId = text("listingId", reference.listingId, 64);
  // Another ListingV2 member, or a listing eBay could not resolve, is not read as absent.
  const listing = fields("listing", reference.listing, listingKeys);
  if (listing.__typename !== "SingleSkuListing" && listing.__typename !== "VariationListing")
    misshapen("listing", named(listing.__typename));
  if (listing.listingId !== listingId) misshapen("listing.listingId", "another listing");
  if (!Array.isArray(listing.items)) unreadable("items", listing.items);
  if (!listing.items.length || listing.items.length > 250) misshapen("items", listing.items.length + " items");
  const hold = listing.listingOnHoldPolicies;
  if (hold !== null) fields("listingOnHoldPolicies", hold, ["__typename"]);
  const terms = fields("listingTerms", listing.listingTerms, ["listingFormat", "lotSize"]);
  const product = fields("sellerProduct", listing.sellerProduct, ["title", "itemCondition"]);
  const condition = nullable("itemCondition", product.itemCondition, ["conditionDescriptors"]);
  const graded = condition
    ? grading(condition.conditionDescriptors)
    : { condition: null, certificate: null, graded: "none" as const };
  const title = product.title;
  if (title !== null && typeof title !== "string") unreadable("title", title);
  const single = listing.items.length === 1;
  const items = listing.items.map((entry): EbayLegacyItem => {
    const item = fields("items", entry, ["sku", "itemSellerProduct", "itemTerms"]);
    if (item.sku !== null && (typeof item.sku !== "string" || item.sku.length > 1024)) unreadable("sku", item.sku);
    const sku = typeof item.sku === "string" && item.sku.trim() ? item.sku : null;
    const about = nullable("itemSellerProduct", item.itemSellerProduct, ["productIdentifiers"]);
    const identifiers = nullable("productIdentifiers", about?.productIdentifiers ?? null, ["ebayProduct"]);
    const ebayProduct = nullable("ebayProduct", identifiers?.ebayProduct ?? null, ["productId"]);
    const itemTerms = fields("itemTerms", item.itemTerms, ["availability", "pricingTerms"]);
    const available = fields("availability", itemTerms.availability, ["quantityAvailable"]).quantityAvailable;
    if (available !== null && count(available) === null) unreadable("quantityAvailable", available);
    return {
      variation: sku && hash(sku),
      product: ebayProduct && text("productId", ebayProduct.productId, 64),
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
    format: text("listingFormat", terms.listingFormat, 32),
    marketplace: text("marketplace", listing.marketplace, 32),
    onHold: hold !== null,
    lotSize: terms.lotSize === null ? null : (count(terms.lotSize) ?? unreadable("lotSize", terms.lotSize)),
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
  let page = 0;
  try {
    return await readEveryPage(post, grant, signal, progress, (asked) => (page = asked));
  } catch (error) {
    if (error instanceof EbayAnswerStopped)
      console.warn("[channels] a seller's eBay listings could not be read", {
        code: error.code,
        page,
        part: error.part,
        found: error.found.slice(0, 500),
      });
    throw error;
  }
}

async function readEveryPage(
  post: EbayPost,
  grant: EbayGrant,
  signal: AbortSignal,
  progress: Progress | undefined,
  asking: (page: number) => void,
): Promise<EbayLegacyListing[]> {
  let state: LegacyProgress = progress?.resume ?? { cursor: null, page: 0, total: null, done: false, listings: [] };
  const seen = new Map(state.listings.map((listing) => [listing.listingId, JSON.stringify(listing)]));
  while (!state.done) {
    signal.throwIfAborted();
    asking(state.page);
    if (state.page >= maximumLegacyPages) incomplete("pagination", "too many pages");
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
    if (response.status === 429 || response.status >= 500) incomplete("status", String(response.status));
    if (response.status !== 200) misshapen("status", response.status + ": " + refusals(response.body));
    const body = record("body", response.body);
    // GraphQL reports refusals, including rate limits, as errors beside the data.
    if (Object.hasOwn(body, "errors")) misshapen("errors", refusals(body));
    const { extensions: _, ...answer } = body;
    const search = fields("data", fields("body", answer, ["data"]).data, ["sellerListingSearch"]).sellerListingSearch;
    const result = record("activeListings", fields("sellerListingSearch", search, ["activeListings"]).activeListings);
    if (result.__typename === "SellerListingSearchInvalidInput") {
      const { validationErrors } = fields("activeListings", result, ["__typename", "validationErrors"]);
      if (!Array.isArray(validationErrors)) unreadable("validationErrors", validationErrors);
      const refused = validationErrors.map((error) => fields("validationErrors", error, ["__typename"]).__typename);
      const expired =
        refused.length > 0 && refused.every((name) => name === "SellerListingSearchInvalidPageCursorError");
      if (state.page === 0 || !expired) misshapen("validationErrors", refused.map(named).join(", "));
      // An expired cursor starts the census again; it never skips ahead.
      await progress?.save({ cursor: null, page: 0, total: null, done: false, listings: [] });
      incomplete("pageCursor", "expired");
    }
    if (result.__typename !== "SellerListings") misshapen("activeListings", named(result.__typename));
    fields("activeListings", result, ["__typename", "listings", "pagination"]);
    const page = result.listings ?? [];
    if (!Array.isArray(page)) unreadable("listings", page);
    if (page.length > pageSize) misshapen("listings", page.length + " listings");
    const listings = state.listings.slice();
    if (result.pagination === null) {
      // eBay omits pagination only when the seller has no active listings.
      if (page.length || state.page > 0) incomplete("pagination", "null");
      state = { cursor: null, page: 1, total: 0, done: true, listings };
    } else {
      const pagination = fields("pagination", result.pagination, ["nextCursor", "totalElements"]);
      // A null total means eBay does not know it, which is not a census.
      const total = count(pagination.totalElements) ?? unreadable("totalElements", pagination.totalElements);
      const next = optionalText("nextCursor", pagination.nextCursor, 2048);
      if (total > maximumLegacyListings || (state.total !== null && total !== state.total))
        incomplete("totalElements", total > maximumLegacyListings ? "too many listings" : "changed between pages");
      for (const entry of page) {
        const listing = parseListing(entry);
        const shape = JSON.stringify(listing);
        const earlier = seen.get(listing.listingId);
        if (earlier !== undefined) {
          // An exact repeat on a later page collapses; a changed one is not a census.
          if (earlier !== shape) incomplete("listings", "one changed between pages");
          continue;
        }
        seen.set(listing.listingId, shape);
        listings.push(listing);
      }
      if (
        listings.length > total ||
        (next === null ? listings.length !== total : !page.length || listings.length >= total)
      )
        incomplete(
          "listings",
          `${listings.length} of ${total}, ${next === null ? "the last page" : "with more pages"}`,
        );
      state = { cursor: next, page: state.page + 1, total, done: next === null, listings };
    }
    await progress?.save(state);
  }
  signal.throwIfAborted();
  return state.listings.slice().sort((a, b) => (a.listingId < b.listingId ? -1 : 1));
}

// What one listing's part of a move answer says. eBay's contract gives a listing an offer ID only
// when it moved, whatever came with it, such as a warning:
// https://developer.ebay.com/api-docs/sell/inventory/resources/listing/methods/bulkMigrateListing
function moveOutcome(row: Record<string, unknown>, succeeded: boolean): "moved" | "refused" | "unclear" {
  const status = count(row.statusCode);
  const items = Array.isArray(row.inventoryItems) ? row.inventoryItems : [];
  const offered = items.some(
    (item) => item && typeof item === "object" && identifier(Reflect.get(item, "offerId"), 64) !== null,
  );
  if (offered)
    return (row.statusCode === undefined ? succeeded : status !== null && status >= 200 && status < 300)
      ? "moved"
      : "unclear";
  return status !== null && status >= 400 && status < 500 ? "refused" : "unclear";
}

// Asks eBay to move up to five of the seller's chosen listings into the Inventory API. A refused request
// changed nothing. After anything else that does not account for a listing (a network failure, a server
// error, an answer without it) eBay may have moved that listing, so it is unclear; what the same answer
// says of the others counts. The caller never repeats an unclear listing without reading eBay first.
export async function requestEbayMove(
  post: EbayPost,
  grant: EbayGrant,
  listingIds: readonly string[],
  signal: AbortSignal,
): Promise<MoveAnswer> {
  const answer: MoveAnswer = { moved: [], refused: [], unclear: [], limited: false };
  const unclear = (found: object): MoveAnswer => {
    console.warn("[channels] a move to eBay's Inventory API could not be confirmed", found);
    const said = new Set([...answer.moved, ...answer.refused.map(({ listingId }) => listingId)]);
    return { ...answer, unclear: listingIds.filter((id) => !said.has(id)) };
  };
  const requests = listingIds.map((listingId) => ({ listingId }));
  let response: Awaited<ReturnType<EbayPost>>;
  try {
    response = await post(migrateUrl(grant), grant.accessToken, { requests }, signal);
  } catch (error) {
    // eBay's request limit counts whatever came with it.
    if (error instanceof EbayAnswerRefused && error.status === 429) return { ...answer, limited: true };
    return unclear({ part: "request", ...failed(error) });
  }
  const { status, body } = response;
  // Rate limited before any move.
  if (status === 429) return { ...answer, limited: true };
  const succeeded = status >= 200 && status < 300;
  const responses: unknown = body && typeof body === "object" ? Reflect.get(body, "responses") : undefined;
  const open = (part: string, found: string, about: unknown = body) => ({
    part,
    found: found.slice(0, 500),
    status,
    errorIds: errorNumbers(about).join(" "),
  });
  if (status >= 400 && status < 500 && responses === undefined) {
    const errorId = errorNumbers(body)[0] ?? null;
    return { ...answer, refused: listingIds.map((listingId) => ({ listingId, errorId })) };
  }
  if (!succeeded && (status < 400 || status >= 500)) return unclear(open("status", shape(body)));
  if (!Array.isArray(responses)) return unclear(open("responses", shape(body)));
  let problem: object | null = null;
  // A listing answered for twice is answered for by neither.
  const answers = new Map<string, unknown[]>();
  for (const entry of responses as unknown[]) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      problem ??= open("responses", kind(entry));
      continue;
    }
    const said: unknown = Reflect.get(entry, "listingId");
    // One listing was asked about, so one answer without its number is about that one.
    const alone = said === undefined && listingIds.length === 1 && responses.length === 1;
    const listingId = alone ? listingIds[0]! : identifier(said, 64);
    if (!listingId || !listingIds.includes(listingId))
      problem ??= open("listingId", listingId ? "not asked for" : kind(said), entry);
    else answers.set(listingId, [...(answers.get(listingId) ?? []), entry]);
  }
  for (const [listingId, entries] of answers) {
    const row = entries[0] as Record<string, unknown>;
    const result = entries.length === 1 ? moveOutcome(row, succeeded) : "unclear";
    if (result === "moved") answer.moved.push(listingId);
    else if (result === "refused") answer.refused.push({ listingId, errorId: errorNumbers(row)[0] ?? null });
    else {
      const [item] = Array.isArray(row.inventoryItems) ? (row.inventoryItems as unknown[]) : [];
      problem ??= open(
        entries.length === 1 ? "statusCode" : "listingId",
        entries.length === 1
          ? `${count(row.statusCode) ?? kind(row.statusCode)}: ${shape(row)}; item: ${shape(item)}`
          : "answered twice",
        row,
      );
    }
  }
  if (answer.moved.length + answer.refused.length === listingIds.length) return answer;
  return unclear(problem ?? open("responses", `${responses.length} of ${listingIds.length} listings`));
}
