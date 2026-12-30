import { ebayHosts, type EbayGrant } from "../../ebay-connection/domain/configuration";
import { readEbayProviderJson } from "../../ebay-connection/api/provider";
import { ebayCertificateDescriptor } from "../../ebay-connection/domain/condition";
import type { ChannelPublicationPrice, ChannelPublicationRejectionCode } from "../../publication-port/domain/contracts";
import type { NewEbayListing } from "../domain/new-listing";

/** One listing as eBay shows it now. */
export type LiveEbayOffer = Readonly<{
  sku: string | null;
  listingId: string | null;
  live: boolean;
  onHold: boolean;
  /** A fixed-price listing on eBay's US site, the only kind Chase Sets manages. */
  managedKind: boolean;
  /** Null when eBay's answer has no readable quantity. That says nothing, least of all that none is left. */
  available: number | null;
  sold: number | null;
  price: ChannelPublicationPrice | null;
}>;
type EbayRefusedPart = Readonly<{
  /** What the part was for, when one call asked for several. */
  about: "item" | "offer" | null;
  status: number;
  errors: readonly Readonly<{
    errorId: number | null;
    message: string | null;
    longMessage: string | null;
    parameters: readonly Readonly<{ name: string | null; value: string | null }>[];
  }>[];
}>;
/** eBay's own words for a call it refused, for the log. */
export type EbayRefusedCall = Readonly<{ call: string; refused: readonly EbayRefusedPart[] }>;

export class EbayPublicationRefusal extends Error {
  constructor(
    readonly code: ChannelPublicationRejectionCode,
    /** What eBay said, for the seller. */
    readonly detail: string | null = null,
    /** Null when it wasn't eBay that refused. */
    readonly answer: EbayRefusedCall | null = null,
  ) {
    super(code);
  }
}

// A slow answer for one listing must not hold back the others sent with it.
const callMs = 15_000;
const maximumBytes = 256 * 1024;

type Body = Record<string, unknown>;
const record = (value: unknown): Body =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Body) : {};
const text = (value: unknown) => (typeof value === "string" && value.length ? value : null);
const count = (value: unknown) => (Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null);

// eBay's own identifiers for "that offer is not there" and "something went wrong on our side".
const offerMissing = 25713;
const systemError = 25001;

function refusal(status: number, errors: unknown): ChannelPublicationRejectionCode {
  const ids = Array.isArray(errors) ? errors.map((error) => record(error).errorId) : [];
  if (status === 429) return "rate-limited";
  // A token can lapse between two calls; the next attempt gets the renewed one.
  if (status === 401 || status === 408 || status >= 500 || ids.includes(systemError)) return "provider-unavailable";
  if (status === 403) return "authorization";
  if (status === 404 || ids.includes(offerMissing)) return "not-found";
  return "validation";
}

function explanation(errors: unknown) {
  const [first] = Array.isArray(errors) ? errors.map(record) : [];
  return (text(first?.longMessage) ?? text(first?.message))?.slice(0, 500) ?? null;
}

/** The call without its identifiers, such as "POST offer/{id}/withdraw". */
const callName = (method: string, path: string) =>
  `${method} ${path.replace(/\?.*$/u, "").replace(/\/[^/]+/u, "/{id}")}`;

/** Bounded, because eBay decides how much it says. */
function refusedPart(status: number, errors: unknown, about: EbayRefusedPart["about"] = null): EbayRefusedPart {
  const short = (value: unknown) =>
    typeof value === "string" || typeof value === "number" ? String(value).slice(0, 300) : null;
  return {
    about,
    status,
    errors: (Array.isArray(errors) ? errors.slice(0, 5).map(record) : []).map((error) => ({
      errorId: Number.isSafeInteger(error.errorId) ? Number(error.errorId) : null,
      message: short(error.message),
      longMessage: short(error.longMessage),
      parameters: (Array.isArray(error.parameters) ? error.parameters.slice(0, 5).map(record) : []).map(
        ({ name, value }) => ({ name: short(name), value: short(value) }),
      ),
    })),
  };
}

async function call(
  transport: typeof fetch,
  grant: EbayGrant,
  path: string,
  method: "GET" | "POST" | "PUT",
  body?: Body,
): Promise<Body> {
  let response: Response;
  let answer: unknown;
  try {
    response = await transport(`${ebayHosts(grant.environment).api}/sell/inventory/v1/${path}`, {
      method,
      signal: AbortSignal.timeout(callMs),
      redirect: "error",
      cache: "no-store",
      headers: {
        authorization: `Bearer ${grant.accessToken}`,
        accept: "application/json",
        ...(body ? { "content-type": "application/json", "content-language": "en-US" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new EbayPublicationRefusal("provider-unavailable");
  }
  // eBay answers a stored item or offer without a body.
  if (method === "PUT" && response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return {};
  }
  try {
    answer = await readEbayProviderJson(response, maximumBytes, true);
  } catch {
    // Without a readable answer the next attempt reads the listing again before it changes anything.
    throw new EbayPublicationRefusal(response.ok ? "provider-unavailable" : refusal(response.status, null), null, {
      call: callName(method, path),
      refused: [refusedPart(response.status, null)],
    });
  }
  if (!response.ok) {
    const { errors } = record(answer);
    throw new EbayPublicationRefusal(refusal(response.status, errors), explanation(errors), {
      call: callName(method, path),
      refused: [refusedPart(response.status, errors)],
    });
  }
  return record(answer);
}

function usdCents(value: unknown): ChannelPublicationPrice | null {
  const { currency, value: amount } = record(value);
  const parts = currency === "USD" && typeof amount === "string" ? /^(\d{1,12})(?:\.(\d{1,2}))?$/u.exec(amount) : null;
  return parts
    ? { amountMinor: Number(parts[1]) * 100 + Number((parts[2] ?? "").padEnd(2, "0")), currency: "USD" }
    : null;
}

const ebayMoney = (price: ChannelPublicationPrice) => ({
  currency: price.currency,
  value: (price.amountMinor / 100).toFixed(2),
});

export async function readEbayOffer(
  transport: typeof fetch,
  grant: EbayGrant,
  offerId: string,
): Promise<LiveEbayOffer> {
  return liveOffer(await call(transport, grant, `offer/${encodeURIComponent(offerId)}`, "GET"));
}

export type EbayListingNow = Omit<LiveEbayOffer, "available"> &
  Readonly<{
    /** Null when eBay's answer has no readable quantity, which is not the same as none. */
    available: number | null;
    /** eBay itself says this offer has no listing any more. False also when eBay's answer says neither. */
    ended: boolean;
  }>;

/**
 * The same read, which also tells an ended listing from one that is only not live. eBay leaves an offer
 * unpublished once its listing ended:
 * https://developer.ebay.com/api-docs/sell/inventory/resources/offer/methods/withdrawOffer
 */
export async function readEbayListingNow(
  transport: typeof fetch,
  grant: EbayGrant,
  offerId: string,
): Promise<EbayListingNow> {
  const offer = await call(transport, grant, `offer/${encodeURIComponent(offerId)}`, "GET");
  const { listingStatus } = record(offer.listing);
  return {
    ...liveOffer(offer),
    available: count(offer.availableQuantity),
    ended:
      offer.status === "UNPUBLISHED" ||
      (offer.status === "PUBLISHED" && (listingStatus === "ENDED" || listingStatus === "EBAY_ENDED")),
  };
}

function liveOffer(offer: Body): LiveEbayOffer {
  const listing = record(offer.listing);
  return {
    sku: text(offer.sku),
    listingId: text(listing.listingId),
    live:
      offer.status === "PUBLISHED" && (listing.listingStatus === "ACTIVE" || listing.listingStatus === "OUT_OF_STOCK"),
    onHold: listing.listingOnHold === true,
    managedKind: offer.marketplaceId === "EBAY_US" && offer.format === "FIXED_PRICE",
    available: count(offer.availableQuantity),
    sold: count(listing.soldQuantity),
    price: usdCents(record(offer.pricingSummary).price),
  };
}

/** Changes a live listing's price, quantity or both. */
export async function changeEbayOffer(
  transport: typeof fetch,
  grant: EbayGrant,
  offer: Readonly<{ sku: string; offerId: string }>,
  change: Readonly<{ quantity?: number; price?: ChannelPublicationPrice }>,
): Promise<void> {
  const { quantity, price } = change;
  const path = "bulk_update_price_quantity";
  const answer = await call(transport, grant, path, "POST", {
    requests: [
      {
        // eBay caps an offer at its item's stock, so both numbers move together.
        ...(quantity === undefined ? {} : { sku: offer.sku, shipToLocationAvailability: { quantity } }),
        offers: [
          {
            offerId: offer.offerId,
            ...(quantity === undefined ? {} : { availableQuantity: quantity }),
            ...(price ? { price: ebayMoney(price) } : {}),
          },
        ],
      },
    ],
  });
  // eBay answers for each part, and a refused part does not make the whole answer an error.
  const parts = Array.isArray(answer.responses) ? answer.responses.map(record) : [];
  const said = (refused: readonly EbayRefusedPart[]) => ({ call: callName("POST", path), refused });
  if (!parts.length)
    throw new EbayPublicationRefusal(
      answer.errors ? refusal(400, answer.errors) : "provider-unavailable",
      explanation(answer.errors),
      said([refusedPart(200, answer.errors)]),
    );
  const refused = parts.filter(({ statusCode }) => statusCode !== 200 && statusCode !== 204);
  const [first] = refused;
  if (first)
    throw new EbayPublicationRefusal(
      refusal(Number(first.statusCode), first.errors),
      explanation(first.errors),
      said(
        refused
          .slice(0, 5)
          .map((part) => refusedPart(Number(part.statusCode), part.errors, part.offerId ? "offer" : "item")),
      ),
    );
}

/** Ends the listing. eBay lists it again under a new number. */
export async function endEbayOffer(transport: typeof fetch, grant: EbayGrant, offerId: string): Promise<void> {
  const path = `offer/${encodeURIComponent(offerId)}/withdraw`;
  const answer = await call(transport, grant, path, "POST");
  // eBay leaves the listing number out when the listing did not end.
  if (!text(answer.listingId))
    throw new EbayPublicationRefusal("provider-unavailable", null, {
      call: callName("POST", path),
      refused: [refusedPart(200, answer.errors ?? answer.warnings)],
    });
}

/** Every offer eBay has for a SKU, published or not. */
export async function readEbaySkuOffers(transport: typeof fetch, grant: EbayGrant, sku: string) {
  let answer: Body;
  try {
    answer = await call(transport, grant, `offer?${new URLSearchParams({ sku })}`, "GET");
  } catch (error) {
    if (error instanceof EbayPublicationRefusal && error.code === "not-found") return [];
    throw error;
  }
  const offers = Array.isArray(answer.offers) ? answer.offers.map(record) : null;
  // An unreadable or partial answer could hide a live listing.
  if (!offers || (answer.total !== undefined && answer.total !== offers.length))
    throw new EbayPublicationRefusal("provider-unavailable");
  return offers.map((offer) => {
    const offerId = text(offer.offerId);
    if (!offerId || offer.sku !== sku) throw new EbayPublicationRefusal("provider-unavailable");
    return {
      offerId,
      listingId: offer.status === "PUBLISHED" ? text(record(offer.listing).listingId) : null,
      published: offer.status === "PUBLISHED",
      managedKind: offer.marketplaceId === "EBAY_US" && offer.format === "FIXED_PRICE",
    };
  });
}

/** Stores the item, then its offer. Nothing is for sale until the offer is published. */
export async function saveEbayDraft(
  transport: typeof fetch,
  grant: EbayGrant,
  listing: NewEbayListing,
  photos: readonly string[],
  offerId: string | null,
): Promise<string> {
  const { sku, quantity, policies } = listing;
  await call(transport, grant, `inventory_item/${encodeURIComponent(sku)}`, "PUT", {
    availability: { shipToLocationAvailability: { quantity } },
    condition: listing.condition.condition,
    conditionDescriptors: [
      ...listing.condition.descriptors.map(([name, value]) => ({ name, values: [value] })),
      ...(listing.certificate ? [{ name: ebayCertificateDescriptor, additionalInfo: listing.certificate }] : []),
    ],
    product: {
      title: listing.title,
      description: listing.description,
      aspects: listing.aspects,
      imageUrls: photos,
    },
  });
  const terms = {
    availableQuantity: quantity,
    categoryId: listing.categoryId,
    merchantLocationKey: listing.merchantLocationKey,
    listingDuration: "GTC",
    pricingSummary: { price: ebayMoney(listing.price) },
    listingPolicies: {
      fulfillmentPolicyId: policies.fulfillment,
      paymentPolicyId: policies.payment,
      returnPolicyId: policies.return,
    },
  };
  if (offerId) {
    await call(transport, grant, `offer/${encodeURIComponent(offerId)}`, "PUT", terms);
    return offerId;
  }
  const created = await call(transport, grant, "offer", "POST", {
    sku,
    marketplaceId: "EBAY_US",
    format: "FIXED_PRICE",
    ...terms,
  });
  return text(created.offerId) ?? unanswered();
}

/** Puts the offer up for sale and returns the eBay listing number. */
export async function publishEbayOffer(transport: typeof fetch, grant: EbayGrant, offerId: string): Promise<string> {
  const answer = await call(transport, grant, `offer/${encodeURIComponent(offerId)}/publish`, "POST");
  return text(answer.listingId) ?? unanswered();
}

function unanswered(): never {
  throw new EbayPublicationRefusal("provider-unavailable");
}
