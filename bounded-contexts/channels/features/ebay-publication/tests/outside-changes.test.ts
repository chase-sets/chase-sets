import { describe, expect, it } from "vitest";
import { ebayVariation } from "../../ebay-connection/domain/sku";
import { compareEbayListing, type ComparedEbayListing } from "../domain/outside-changes";
import { readEbayListingNow, type EbayListingNow } from "../api/provider";
import { fakeEbay } from "./fake-ebay";

const grant = { environment: "sandbox", accessToken: "synthetic-token" } as const;
const usd = (amountMinor: number) => ({ amountMinor, currency: "USD" });
const managed: ComparedEbayListing = {
  externalListingId: "123",
  variation: ebayVariation("test"),
  sent: true,
  wanted: { price: usd(1500), quantity: 2, hash: "a".repeat(64) },
};
const settled = { unread: 0, known: true };

const now = (changes: Parameters<typeof fakeEbay>[0] = {}) =>
  readEbayListingNow(fakeEbay(changes).transport, grant, "900");
async function verdict(
  changes: Parameters<typeof fakeEbay>[0],
  over: Partial<{ listing: ComparedEbayListing; sales: typeof settled; stock: number | null }> = {},
) {
  const seen: EbayListingNow = await now(changes);
  return compareEbayListing({ listing: managed, sales: settled, stock: 10, ...over, seen });
}

describe("what someone changed on eBay", () => {
  it("finds nothing while eBay shows what Chase Sets would send", async () => {
    expect(await verdict({})).toEqual({ kind: "same" });
  });

  it("finds another price or quantity, with both sides", async () => {
    expect(await verdict({ price: "12.00" })).toMatchObject({
      kind: "different",
      observed: { price: usd(1200), quantity: 2 },
      wanted: { price: usd(1500), quantity: 2 },
    });
    expect(await verdict({ quantity: 5 })).toMatchObject({
      kind: "different",
      observed: { quantity: 5 },
      wanted: { quantity: 2 },
    });
    expect(await verdict({ quantity: 1 })).toMatchObject({ kind: "different", observed: { quantity: 1 } });
  });

  it("does not take a sale for a change", async () => {
    expect(await verdict({ quantity: 1, sold: 1 }, { sales: { unread: 1, known: true } })).toEqual({ kind: "same" });
    // The last one sold: eBay shows none, and Chase Sets has not read the order yet.
    const last = { ...managed, wanted: { ...managed.wanted!, quantity: 1 } };
    expect(
      await verdict(
        { quantity: 0, sold: 1, listingStatus: "OUT_OF_STOCK" },
        { listing: last, sales: { unread: 1, known: true } },
      ),
    ).toEqual({ kind: "same" });
  });

  it("names the same price change the same way while the listing sells", async () => {
    const before = await verdict({ price: "12.00" });
    const after = await verdict({ price: "12.00", quantity: 1, sold: 1 }, { sales: { unread: 1, known: true } });
    expect(before).toMatchObject({ kind: "different" });
    expect(after).toMatchObject({ kind: "different", fingerprint: Reflect.get(before, "fingerprint") });
    expect(await verdict({ price: "12.01" })).not.toMatchObject({ fingerprint: Reflect.get(before, "fingerprint") });
  });

  it("finds a listing put back on sale that Chase Sets took off, whatever its price", async () => {
    const off = { ...managed, wanted: { ...managed.wanted!, price: null, quantity: 0 } };
    expect(await verdict({ quantity: 0, listingStatus: "OUT_OF_STOCK", price: "9.00" }, { listing: off })).toEqual({
      kind: "same",
    });
    expect(await verdict({ quantity: 3, price: "9.00" }, { listing: off })).toMatchObject({
      kind: "different",
      observed: { price: usd(900), quantity: 3 },
      wanted: { price: usd(900), quantity: 0 },
    });
  });

  it("says a listing ended only when eBay says so", async () => {
    for (const gone of [
      { status: "UNPUBLISHED", listingStatus: "ENDED" },
      { status: "UNPUBLISHED", extra: { listing: undefined } },
      { listingStatus: "ENDED" },
      { listingStatus: "EBAY_ENDED" },
    ])
      expect(await verdict(gone)).toEqual({ kind: "ended", fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
    for (const unsure of [
      { listingStatus: "INACTIVE" },
      { listingStatus: "SOMETHING_NEW" },
      { extra: { status: undefined } },
      { extra: { listing: undefined } },
    ])
      expect(await verdict(unsure)).toEqual({ kind: "unclear" });
  });

  it("expects a listing Chase Sets took off sale to be gone, but not up under another number", async () => {
    const off = { ...managed, wanted: { ...managed.wanted!, price: null, quantity: 0 } };
    for (const gone of [
      { status: "UNPUBLISHED", listingStatus: "ENDED" },
      { status: "UNPUBLISHED", extra: { listing: undefined } },
      { listingStatus: "ENDED" },
    ])
      for (const listing of [off, { ...off, sent: false }])
        for (const unread of [0, 1])
          expect(await verdict(gone, { listing, sales: { unread, known: true } })).toEqual({ kind: "same" });
    expect(await verdict({ listingId: "124" }, { listing: off })).toMatchObject({ kind: "relisted" });
    // Without knowing what Chase Sets wanted, a listing that is gone did end.
    expect(await verdict({ listingStatus: "ENDED" }, { listing: { ...managed, wanted: null } })).toMatchObject({
      kind: "ended",
    });
  });

  it("waits with an end that a sale may explain", async () => {
    const gone = { status: "UNPUBLISHED", listingStatus: "ENDED", sold: null };
    expect(await verdict(gone, { sales: { unread: 1, known: false } })).toEqual({ kind: "unclear" });
    // eBay stops giving the sold count of a listing that ended.
    expect(await verdict(gone, { sales: { unread: 0, known: false } })).toMatchObject({ kind: "ended" });
  });

  it("finds a listing relisted under another number", async () => {
    expect(await verdict({ listingId: "124" })).toEqual({
      kind: "relisted",
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(await verdict({ listingId: "124", listingStatus: "INACTIVE" })).toEqual({ kind: "unclear" });
  });

  it("gives no answer about a listing it cannot compare", async () => {
    for (const changes of [
      { sku: "other" },
      { extra: { sku: undefined } },
      { extra: { format: "AUCTION" } },
      { extra: { marketplaceId: "EBAY_GB" } },
      { extra: { listing: { listingId: "123", listingStatus: "ACTIVE", listingOnHold: true } } },
      { extra: { pricingSummary: { price: { currency: "EUR", value: "15.00" } } } },
      { extra: { availableQuantity: undefined } },
      { extra: { availableQuantity: null } },
      { extra: { availableQuantity: "2" } },
      { extra: { availableQuantity: -1 } },
    ])
      expect(await verdict(changes)).toEqual({ kind: "unclear" });
    // Also where none is what Chase Sets expects: someone may have put it back on sale.
    const off = { ...managed, wanted: { ...managed.wanted!, price: null, quantity: 0 } };
    expect(await verdict({ extra: { availableQuantity: undefined } }, { listing: off })).toEqual({ kind: "unclear" });
    expect(await verdict({ price: "12.00" }, { stock: null })).toEqual({ kind: "unclear" });
    // What Chase Sets sent last did not arrive, so the difference is its own.
    expect(await verdict({ price: "12.00" }, { listing: { ...managed, sent: false } })).toEqual({ kind: "unclear" });
    expect(await verdict({ price: "12.00" }, { listing: { ...managed, wanted: null } })).toEqual({ kind: "unclear" });
  });

  it("does not offer more than is in stock when nobody changed eBay", async () => {
    // One sold here a moment ago and eBay has not been told yet: the same on the next look only if it stays so.
    expect(await verdict({ quantity: 2 }, { stock: 1 })).toMatchObject({ kind: "different", wanted: { quantity: 1 } });
  });
});
