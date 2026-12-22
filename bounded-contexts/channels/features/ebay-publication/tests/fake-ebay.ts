import { vi } from "vitest";

type Offer = Readonly<{
  quantity: number;
  price: string;
  sold: number | null;
  listingId: string;
  listingStatus: string;
  status: string;
  sku: string;
  extra: Readonly<Record<string, unknown>>;
}>;
type Failure = Readonly<{ status: number; body?: unknown }> | "unreachable";

const offerPath = "/sell/inventory/v1/offer/900";

/** One eBay listing that remembers what was changed on it, and can be told to refuse the next call. */
export function fakeEbay(changes: Partial<Offer> = {}) {
  let offer: Offer = {
    quantity: 2,
    price: "15.00",
    sold: 0,
    listingId: "123",
    listingStatus: "ACTIVE",
    status: "PUBLISHED",
    sku: "test",
    extra: {},
    ...changes,
  };
  const failures = new Map<"read" | "change" | "end", Failure>();
  let soldBeforeChanges = 0;
  const calls: Readonly<{ path: string; body: unknown }>[] = [];
  const answer = (kind: "read" | "change" | "end", success: () => Response) => {
    const failure = failures.get(kind);
    if (!failure) return success();
    if (failure === "unreachable") throw new TypeError("synthetic network failure");
    return Response.json(failure.body ?? {}, { status: failure.status });
  };
  const transport = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ path: `${url.host}${url.pathname}`, body });
    if (url.pathname === offerPath)
      return answer("read", () =>
        Response.json({
          offerId: "900",
          sku: offer.sku,
          status: offer.status,
          format: "FIXED_PRICE",
          marketplaceId: "EBAY_US",
          availableQuantity: offer.quantity,
          pricingSummary: { price: { currency: "USD", value: offer.price } },
          listing: {
            listingId: offer.listingId,
            listingStatus: offer.listingStatus,
            ...(offer.sold === null ? {} : { soldQuantity: offer.sold }),
          },
          ...offer.extra,
        }),
      );
    if (url.pathname === `${offerPath}/withdraw`)
      return answer("end", () => {
        offer = { ...offer, status: "UNPUBLISHED", listingStatus: "ENDED" };
        return Response.json({ listingId: offer.listingId });
      });
    if (url.pathname !== "/sell/inventory/v1/bulk_update_price_quantity") throw new Error("Unexpected eBay call.");
    return answer("change", () => {
      const change = body.requests[0].offers[0];
      if (soldBeforeChanges > 0) {
        soldBeforeChanges -= 1;
        offer = { ...offer, quantity: offer.quantity - 1, sold: (offer.sold ?? 0) + 1 };
      }
      offer = {
        ...offer,
        quantity: change.availableQuantity ?? offer.quantity,
        price: change.price?.value ?? offer.price,
      };
      return Response.json({ responses: [{ statusCode: 200, offerId: "900", sku: offer.sku }] });
    });
  });
  return {
    transport: transport as unknown as typeof fetch,
    calls,
    get offer() {
      return offer;
    },
    set(next: Partial<Offer>) {
      offer = { ...offer, ...next };
    },
    /** A buyer takes one: eBay lowers its own quantity at once. */
    sell(quantity = 1) {
      offer = { ...offer, quantity: offer.quantity - quantity, sold: (offer.sold ?? 0) + quantity };
    },
    /** A buyer takes one just before each of the next changes arrives. */
    sellBeforeChanges(times: number) {
      soldBeforeChanges = times;
    },
    fail(kind: "read" | "change" | "end", failure: Failure | null) {
      if (failure) failures.set(kind, failure);
      else failures.delete(kind);
    },
    changes: () => calls.filter((call) => call.body !== null).map((call) => call.body),
  };
}
