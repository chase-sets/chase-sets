import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelPublicationResult } from "../../publication-port/domain/contracts";
import { createChannelProviderRegistry } from "../../publication-port/api/registry";
import type * as Store from "../read-model/store";
import { fakeEbay } from "./fake-ebay";

const store = vi.hoisted(() => ({
  readEbayListingStock: vi.fn(),
  readManagedEbayListing: vi.fn(),
  recordEbaySoldCount: vi.fn(),
}));
vi.mock("../read-model/store", async (original) => ({ ...(await original<typeof Store>()), ...store }));
const { createEbayPublicationRuntime } = await import("../api/runtime");

const listing: Store.ManagedEbayListing = {
  connectionId: "connection",
  accountId: "account",
  listingId: "listing",
  externalListingId: "123",
  externalOfferId: "900",
  variation: createHash("sha256").update("test").digest("hex"),
};
const target = {
  operationId: "operation",
  connectionId: "connection",
  channelListingId: "channel-listing",
  listingRevision: 3,
};
const succeeded: ChannelPublicationResult = {
  kind: "succeeded",
  externalListingId: "123",
  externalOfferId: "900",
};
const rejected = (code: string) => ({ kind: "rejected", code });

function shop(ebay = fakeEbay(), stock = 10) {
  const resolve = vi.fn(async () => ({ kind: "resolved", publishableQuantity: stock }));
  const runtime = createEbayPublicationRuntime({
    db: {} as never,
    ebayConnection: {
      environment: "sandbox",
      withSellerSetupCredential: (async (_target: unknown, work: (...input: unknown[]) => unknown) =>
        work({}, { environment: "sandbox" }, { accessToken: "synthetic-token" })) as never,
    },
    listingComposition: { resolveChannelPublishableQuantity: resolve as never },
    outboundSync: { clearOutboundOperationLane: vi.fn(), enqueueReconciliationRepair: vi.fn() },
    transport: ebay.transport,
  });
  const publication = createChannelProviderRegistry(runtime.descriptors).get({
    providerKey: "ebay",
    environment: "sandbox",
  })?.publication;
  if (!publication || !("updatePriceQuantity" in publication)) throw new Error("eBay publication is missing");
  return {
    ebay,
    resolve,
    update: (quantity: number, amountMinor = 1500) =>
      publication.updatePriceQuantity({ ...target, quantity, price: { amountMinor, currency: "USD" } }),
    delist: () => publication.delistListing(target),
  };
}

beforeEach(() => {
  store.readManagedEbayListing.mockReset().mockResolvedValue(listing);
  store.recordEbaySoldCount.mockReset().mockResolvedValue({ unread: 0, known: true });
  store.readEbayListingStock.mockReset().mockResolvedValue("gone");
});

describe("eBay price and quantity", () => {
  it("sends only what differs, and nothing when eBay already shows it", async () => {
    const { ebay, update } = shop();
    expect(await update(2)).toEqual(succeeded);
    expect(ebay.changes()).toEqual([]);
    expect(await update(2, 1234)).toEqual(succeeded);
    expect(await update(5, 1234)).toEqual(succeeded);
    expect(ebay.changes()).toEqual([
      { requests: [{ offers: [{ offerId: "900", price: { currency: "USD", value: "12.34" } }] }] },
      {
        requests: [
          {
            sku: "test",
            shipToLocationAvailability: { quantity: 5 },
            offers: [{ offerId: "900", availableQuantity: 5 }],
          },
        ],
      },
    ]);
    expect(new Set(ebay.calls.map((call) => call.path.split("/")[0]))).toEqual(new Set(["api.sandbox.ebay.com"]));
  });

  it("never offers a unit eBay already sold or that is no longer in stock", async () => {
    const { ebay, resolve, update } = shop(fakeEbay({ quantity: 3 }), 4);
    ebay.sell();
    store.recordEbaySoldCount.mockResolvedValue({ unread: 1, known: true });
    // The change was asked for when five were in stock. One has sold elsewhere since, one on eBay.
    expect(await update(5)).toEqual(succeeded);
    expect(ebay.offer.quantity).toBe(3);
    expect(store.recordEbaySoldCount).toHaveBeenCalledWith(expect.anything(), listing, 1);
    // Orders are weighed before stock is read, so a sale recorded in between is never missed.
    expect(store.recordEbaySoldCount.mock.invocationCallOrder[0]).toBeLessThan(resolve.mock.invocationCallOrder[0]!);
  });

  it("takes back a unit that sold while its quantity was being changed", async () => {
    const { ebay, update } = shop();
    store.recordEbaySoldCount.mockImplementation(async (_db, _listing, sold: number) => ({
      unread: sold,
      known: true,
    }));
    ebay.sellBeforeChanges(1);
    expect(await update(5)).toEqual(succeeded);
    expect(ebay.offer).toMatchObject({ quantity: 4, sold: 1 });
    expect(ebay.changes()).toHaveLength(2);
    ebay.sellBeforeChanges(9);
    expect(await update(9)).toEqual(rejected("provider-unavailable"));
    ebay.sellBeforeChanges(0);
    expect(await update(9)).toEqual(succeeded);
    expect(ebay.offer).toMatchObject({ quantity: 5, sold: 4 });
  });

  it.each([undefined, null, "2", -1])("never takes an unreadable quantity (%o) for none", async (availableQuantity) => {
    const odd = (stock: number, extra = {}) => shop(fakeEbay({ extra: { availableQuantity, ...extra } }), stock);
    const off = odd(0);
    expect(await off.delist()).toEqual(succeeded);
    expect(off.ebay.offer.quantity).toBe(0);
    const none = odd(0);
    expect(await none.update(3)).toEqual(succeeded);
    expect(none.ebay.offer.quantity).toBe(0);
    const some = odd(4);
    expect(await some.update(4)).toEqual(succeeded);
    expect(some.ebay.offer.quantity).toBe(4);
    store.recordEbaySoldCount.mockResolvedValue({ unread: 0, known: false });
    const uncounted = odd(1);
    expect(await uncounted.update(1)).toEqual(succeeded);
    expect(uncounted.ebay.offer.quantity).toBe(1);
    // One change each: that eBay still does not say what it shows is no reason to send it again.
    for (const { ebay } of [off, none, some, uncounted]) expect(ebay.changes()).toHaveLength(1);
  });

  it("repeats an attempt that did not clearly finish without changing the listing twice", async () => {
    const { ebay, update } = shop();
    ebay.fail("change", "unreachable");
    expect(await update(4)).toEqual(rejected("provider-unavailable"));
    ebay.fail("change", null);
    expect(await update(4)).toEqual(succeeded);
    expect(await update(4)).toEqual(succeeded);
    expect(ebay.changes()).toHaveLength(2);
    expect(ebay.offer.quantity).toBe(4);
  });

  it.each([
    [429, undefined, "rate-limited"],
    [500, undefined, "provider-unavailable"],
    [401, undefined, "provider-unavailable"],
    [403, undefined, "authorization"],
    [404, undefined, "not-found"],
    [400, { errors: [{ errorId: 25713 }] }, "not-found"],
    [400, { errors: [{ errorId: 25001 }] }, "provider-unavailable"],
    [400, { errors: [{ errorId: 25002 }] }, "validation"],
  ])("reads eBay's %i %o as %s", async (status, body, code) => {
    const { ebay, update } = shop();
    ebay.fail("read", { status, body });
    expect(await update(4)).toEqual(rejected(code));
    ebay.fail("read", null);
    ebay.fail("change", { status, body });
    expect(await update(4)).toEqual(rejected(code));
    expect(ebay.offer.quantity).toBe(2);
  });

  it("reports a part eBay refused inside an answer that says success", async () => {
    const { ebay, update } = shop();
    ebay.fail("change", { status: 207, body: { responses: [{ statusCode: 400, errors: [{ errorId: 25002 }] }] } });
    expect(await update(4)).toEqual(rejected("validation"));
    ebay.fail("change", { status: 207, body: { errors: [{ errorId: 25002 }] } });
    expect(await update(4)).toEqual(rejected("validation"));
    ebay.fail("change", { status: 200, body: {} });
    expect(await update(4)).toEqual(rejected("provider-unavailable"));
  });

  describe("eBay's own reason", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    beforeEach(() => void warn.mockClear());
    const logged = (line = "[channels] eBay refused a change to a listing") =>
      warn.mock.calls.filter(([what]) => what === line).map(([, line]) => JSON.parse(String(line)));
    const ids = { operationId: "operation", connectionId: "connection", channelListingId: "channel-listing" };
    const condition = {
      errorId: 25059,
      domain: "API_INVENTORY",
      message: "Synthetic short text",
      longMessage: "Synthetic long text",
      parameters: [
        { name: "additionalInfo", value: "Synthetic value" },
        { name: "0", value: 2750 },
      ],
    };
    const conditionLogged = {
      errorId: 25059,
      message: "Synthetic short text",
      longMessage: "Synthetic long text",
      parameters: [
        { name: "additionalInfo", value: "Synthetic value" },
        { name: "0", value: "2750" },
      ],
    };

    it("is logged for a call refused as a whole, with the call and never a token or an offer number", async () => {
      const { ebay, update } = shop();
      ebay.fail("change", { status: 400, body: { errors: [condition] } });
      expect(await update(4)).toEqual(rejected("validation"));
      expect(logged()).toEqual([
        {
          ...ids,
          call: "POST bulk_update_price_quantity",
          refused: [{ about: null, status: 400, errors: [conditionLogged] }],
        },
      ]);
      ebay.fail("read", { status: 403, body: { errors: [{ errorId: 1100, message: "Synthetic refusal" }] } });
      expect(await update(4)).toEqual(rejected("authorization"));
      expect(logged()[1]).toEqual({
        ...ids,
        call: "GET offer/{id}",
        refused: [
          {
            about: null,
            status: 403,
            errors: [{ errorId: 1100, message: "Synthetic refusal", longMessage: null, parameters: [] }],
          },
        ],
      });
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/synthetic-token|900/u);
    });

    it("is logged for each part eBay refused inside an answer that says success", async () => {
      const { ebay, update } = shop();
      ebay.fail("change", {
        status: 207,
        body: {
          responses: [
            { statusCode: 200, sku: "other" },
            { statusCode: 400, sku: "test", errors: [condition] },
            { statusCode: 400, sku: "test", offerId: "900", errors: [{ errorId: 25002 }] },
          ],
        },
      });
      expect(await update(4)).toEqual(rejected("validation"));
      expect(logged()).toEqual([
        {
          ...ids,
          call: "POST bulk_update_price_quantity",
          refused: [
            { about: "item", status: 400, errors: [conditionLogged] },
            {
              about: "offer",
              status: 400,
              errors: [{ errorId: 25002, message: null, longMessage: null, parameters: [] }],
            },
          ],
        },
      ]);
    });

    it("is logged for both calls when a listing can't be taken off sale", async () => {
      const { ebay, delist } = shop();
      ebay.fail("change", { status: 400, body: { errors: [condition] } });
      ebay.fail("end", { status: 200, body: { warnings: [{ errorId: 25402 }] } });
      expect(await delist()).toEqual(rejected("provider-unavailable"));
      expect(logged().map(({ call, refused }) => [call, refused[0].errors[0].errorId])).toEqual([
        ["POST bulk_update_price_quantity", 25059],
        ["POST offer/{id}/withdraw", 25402],
      ]);
    });

    it("is not claimed for a success that does not say whether the change was made", async () => {
      const { ebay, update, delist } = shop();
      ebay.fail("change", { status: 200, body: {} });
      expect(await update(4)).toEqual(rejected("provider-unavailable"));
      ebay.fail("change", { status: 200, body: "x".repeat(300_000) });
      expect(await update(4)).toEqual(rejected("provider-unavailable"));
      ebay.fail("change", { status: 400, body: { errors: [condition] } });
      ebay.fail("end", { status: 200, body: {} });
      expect(await delist()).toEqual(rejected("provider-unavailable"));
      expect(logged()).toHaveLength(1);
      const unread = { ...ids, status: 200 };
      expect(logged("[channels] eBay's answer to a change of a listing could not be read")).toEqual([
        { ...unread, call: "POST bulk_update_price_quantity" },
        { ...unread, call: "POST bulk_update_price_quantity" },
        { ...unread, call: "POST offer/{id}/withdraw" },
      ]);
    });

    it("is bounded, survives an answer it can't read, and is not logged when nothing was refused", async () => {
      const { ebay, update } = shop();
      expect(await update(4)).toEqual(succeeded);
      expect(await update(4)).toEqual(succeeded);
      expect(logged()).toEqual([]);
      const long = "x".repeat(5000);
      const parameters = Array.from({ length: 40 }, () => ({ name: long, value: long }));
      const errors = Array.from({ length: 40 }, () => ({
        errorId: 25002,
        message: long,
        longMessage: long,
        parameters,
      }));
      ebay.fail("change", { status: 400, body: { errors } });
      expect(await update(5)).toEqual(rejected("validation"));
      expect(String(warn.mock.calls[0]?.[1]).length).toBeLessThan(20_000);
      ebay.fail("change", { status: 400, body: { errors: ["odd", null, { errorId: "25002", parameters: "odd" }] } });
      expect(await update(5)).toEqual(rejected("validation"));
      const nothing = { errorId: null, message: null, longMessage: null, parameters: [] };
      expect(logged()[1].refused).toEqual([{ about: null, status: 400, errors: [nothing, nothing, nothing] }]);
    });
  });

  it("leaves a listing alone that is not the one the seller manages", async () => {
    for (const changes of [
      { listingId: "124" },
      { sku: "other" },
      { extra: { format: "AUCTION" } },
      { extra: { marketplaceId: "EBAY_GB" } },
      { extra: { listing: { listingId: "123", listingStatus: "ACTIVE", listingOnHold: true } } },
    ]) {
      const { ebay, update, delist } = shop(fakeEbay(changes));
      expect(await update(4)).toEqual(rejected("conflict"));
      expect(await delist()).toEqual(rejected("conflict"));
      ebay.set({ quantity: 0 });
      expect(await delist()).toEqual(rejected("conflict"));
      expect(ebay.changes()).toEqual([]);
    }
    const ended = shop(fakeEbay({ listingStatus: "ENDED" }));
    expect(await ended.update(4)).toEqual(rejected("not-found"));
    store.readManagedEbayListing.mockResolvedValue(null);
    const unmanaged = shop();
    expect(await unmanaged.update(4)).toEqual(rejected("not-found"));
    expect(unmanaged.ebay.calls).toEqual([]);
  });

  it("takes a listing off sale by setting it to zero, and brings the same listing back", async () => {
    const { ebay, update, delist } = shop();
    expect(await delist()).toEqual(succeeded);
    expect(ebay.offer).toMatchObject({ quantity: 0, status: "PUBLISHED", listingId: "123" });
    expect(await delist()).toEqual(succeeded);
    expect(ebay.changes()).toHaveLength(1);
    ebay.set({ listingStatus: "OUT_OF_STOCK" });
    expect(await update(3)).toEqual(succeeded);
    expect(ebay.offer).toMatchObject({ quantity: 3, listingId: "123" });
  });

  it("leaves a listing up that eBay does not let go to zero while its item is still in stock", async () => {
    const { ebay, delist } = shop();
    ebay.fail("change", { status: 400, body: { errors: [{ errorId: 25002 }] } });
    store.readEbayListingStock.mockResolvedValue("in-stock");
    expect(await delist()).toEqual(rejected("validation"));
    // Soon again, because it may be sold out.
    store.readEbayListingStock.mockResolvedValue("unknown");
    expect(await delist()).toEqual(rejected("provider-unavailable"));
    store.readEbayListingStock.mockRejectedValue(new Error("synthetic"));
    expect(await delist()).toEqual(rejected("provider-unavailable"));
    expect(ebay.offer).toMatchObject({ status: "PUBLISHED", quantity: 2 });
    expect(ebay.calls.filter((call) => call.path.endsWith("/withdraw"))).toEqual([]);
    // Decided once the stock is known.
    store.readEbayListingStock.mockResolvedValue("in-stock");
    expect(await delist()).toEqual(rejected("validation"));
    // The change can go through later, once the seller or eBay cleared what stopped it.
    ebay.fail("change", null);
    expect(await delist()).toEqual(succeeded);
    expect(ebay.offer).toMatchObject({ status: "PUBLISHED", quantity: 0 });
  });

  it("ends a sold out listing eBay does not let stay at zero, and accepts one that is already gone", async () => {
    const { ebay, delist } = shop();
    ebay.fail("change", { status: 400, body: { errors: [{ errorId: 25002 }] } });
    ebay.fail("end", { status: 200, body: { warnings: [{ errorId: 25402 }] } });
    expect(await delist()).toEqual(rejected("provider-unavailable"));
    ebay.fail("end", null);
    expect(await delist()).toEqual(succeeded);
    expect(ebay.offer.status).toBe("UNPUBLISHED");
    expect(await delist()).toEqual(succeeded);
    ebay.fail("read", { status: 404 });
    expect(await delist()).toEqual(succeeded);
    const busy = shop();
    busy.ebay.fail("change", { status: 503 });
    expect(await busy.delist()).toEqual(rejected("provider-unavailable"));
    expect(busy.ebay.offer).toMatchObject({ status: "PUBLISHED", quantity: 2 });
  });
});
