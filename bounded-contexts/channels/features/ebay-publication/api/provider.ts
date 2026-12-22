import { ebayHosts, type EbayGrant } from "../../ebay-connection/domain/configuration";
import { readEbayProviderJson } from "../../ebay-connection/api/provider";
import type { ChannelPublicationPrice, ChannelPublicationRejectionCode } from "../../publication-port/domain/contracts";

/** One listing as eBay shows it now. */
export type LiveEbayOffer = Readonly<{
  sku: string | null;
  listingId: string | null;
  live: boolean;
  onHold: boolean;
  /** A fixed-price listing on eBay's US site, the only kind Chase Sets manages. */
  managedKind: boolean;
  available: number;
  sold: number | null;
  price: ChannelPublicationPrice | null;
}>;
export class EbayPublicationRefusal extends Error {
  constructor(readonly code: ChannelPublicationRejectionCode) {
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

async function call(
  transport: typeof fetch,
  grant: EbayGrant,
  path: string,
  method: "GET" | "POST",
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
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new EbayPublicationRefusal("provider-unavailable");
  }
  try {
    answer = await readEbayProviderJson(response, maximumBytes, true);
  } catch {
    // Without a readable answer the next attempt reads the listing again before it changes anything.
    throw new EbayPublicationRefusal(response.ok ? "provider-unavailable" : refusal(response.status, null));
  }
  if (!response.ok) throw new EbayPublicationRefusal(refusal(response.status, record(answer).errors));
  return record(answer);
}

function usdCents(value: unknown): ChannelPublicationPrice | null {
  const { currency, value: amount } = record(value);
  const parts = currency === "USD" && typeof amount === "string" ? /^(\d{1,12})(?:\.(\d{1,2}))?$/u.exec(amount) : null;
  return parts
    ? { amountMinor: Number(parts[1]) * 100 + Number((parts[2] ?? "").padEnd(2, "0")), currency: "USD" }
    : null;
}

export async function readEbayOffer(
  transport: typeof fetch,
  grant: EbayGrant,
  offerId: string,
): Promise<LiveEbayOffer> {
  const offer = await call(transport, grant, `offer/${encodeURIComponent(offerId)}`, "GET");
  const listing = record(offer.listing);
  return {
    sku: text(offer.sku),
    listingId: text(listing.listingId),
    live:
      offer.status === "PUBLISHED" && (listing.listingStatus === "ACTIVE" || listing.listingStatus === "OUT_OF_STOCK"),
    onHold: listing.listingOnHold === true,
    managedKind: offer.marketplaceId === "EBAY_US" && offer.format === "FIXED_PRICE",
    available: count(offer.availableQuantity) ?? 0,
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
  const answer = await call(transport, grant, "bulk_update_price_quantity", "POST", {
    requests: [
      {
        // eBay caps an offer at its item's stock, so both numbers move together.
        ...(quantity === undefined ? {} : { sku: offer.sku, shipToLocationAvailability: { quantity } }),
        offers: [
          {
            offerId: offer.offerId,
            ...(quantity === undefined ? {} : { availableQuantity: quantity }),
            ...(price ? { price: { currency: price.currency, value: (price.amountMinor / 100).toFixed(2) } } : {}),
          },
        ],
      },
    ],
  });
  // eBay answers for each part, and a refused part does not make the whole answer an error.
  const parts = Array.isArray(answer.responses) ? answer.responses.map(record) : [];
  if (!parts.length)
    throw new EbayPublicationRefusal(answer.errors ? refusal(400, answer.errors) : "provider-unavailable");
  const refused = parts.find(({ statusCode }) => statusCode !== 200 && statusCode !== 204);
  if (refused) throw new EbayPublicationRefusal(refusal(Number(refused.statusCode), refused.errors));
}

/** Ends the listing. eBay lists it again under a new number. */
export async function endEbayOffer(transport: typeof fetch, grant: EbayGrant, offerId: string): Promise<void> {
  const answer = await call(transport, grant, `offer/${encodeURIComponent(offerId)}/withdraw`, "POST");
  // eBay leaves the listing number out when the listing did not end.
  if (!text(answer.listingId)) throw new EbayPublicationRefusal("provider-unavailable");
}
