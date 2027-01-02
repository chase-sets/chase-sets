import { catalogSeedIds } from "@chase-sets/catalog-seed/ids";
import { describe, expect, it } from "vitest";
import type { EbayLegacyItem, EbayLegacyListing } from "../../ebay-connection/domain/legacy-listings";
import type { EbayOffer, Stock } from "../../ebay-connection/domain/listing-matches";
import { ebaySku, ebayVariation } from "../../ebay-connection/domain/sku";
import {
  judgeListingLabels,
  parseLabelCommand,
  readBackDelays,
  settledStatus,
  singleListings,
} from "../domain/listing-labels";

const scope = { connectionId: "conn", bindingId: "seller", setupGeneration: 2, writable: true };
const item: EbayLegacyItem = {
  variation: null,
  product: "567",
  quantity: 1,
  priceUsd: "15.00",
  condition: "LIKE_NEW",
  certificate: null,
  graded: "none",
};
const listing = (change: Partial<EbayLegacyListing> = {}, itemChange: Partial<EbayLegacyItem> = {}) => ({
  listingId: "110123456789",
  title: "Dragonite",
  format: "FIXED_PRICE",
  marketplace: "EBAY_US",
  onHold: false,
  lotSize: null,
  items: [{ ...item, ...itemChange }],
  ...change,
});
const stock: Stock = {
  listingId: "lst_a",
  itemId: "itm_01-A",
  revision: "2:1:1:1",
  title: "Dragonite",
  subtitle: "Fossil",
  quantity: 1,
  priceUsd: "14.00",
  product: "567",
  condition: "LIKE_NEW",
  certificate: null,
  location: "storage-1",
  graded: false,
};
const slab: Stock = { ...stock, itemId: "itm_slab", listingId: "lst_slab", graded: true, certificate: "12345678" };
const offer: EbayOffer = {
  listingId: "555",
  offerId: "900",
  variation: "a".repeat(64),
  title: "Other",
  quantity: 1,
  priceUsd: "15.00",
  product: "999",
  condition: "LIKE_NEW",
  certificate: null,
  location: "store",
  supported: true,
};
const judge = (
  listings: readonly EbayLegacyListing[],
  copies: readonly Stock[] = [stock],
  offers: readonly EbayOffer[] = [],
  waiting: readonly string[] = [],
  within = scope,
  single: readonly string[] = listings.map(({ listingId }) => listingId),
) => judgeListingLabels(within, offers, copies, null, listings, new Set(single), new Set(waiting));

describe("which listings can get a custom label", () => {
  it("offers a listing without one the SKU of the only inventory item it matches", () => {
    const list = judge([listing()]);
    expect(list).toMatchObject({ total: 1, skipped: [] });
    expect(list.choices).toEqual([
      {
        key: expect.stringMatching(/^[a-f0-9]{64}$/u),
        listingId: "110123456789",
        title: "Dragonite",
        quantity: 1,
        priceUsd: "15.00",
        itemId: "itm_01-A",
        itemTitle: "Dragonite",
        itemSubtitle: "Fossil",
        label: "itm01A",
      },
    ]);
    expect(list.choices[0]!.label).toBe(ebaySku(stock.itemId));
  });

  it("finds a graded card by its certificate", () => {
    const graded = listing({}, { product: null, certificate: "12345678", graded: "complete" });
    expect(judge([graded], [stock, slab]).choices).toMatchObject([{ itemId: "itm_slab", label: "itmslab" }]);
  });

  it("labels a slab eBay files under Other only when the title names its company", () => {
    const ags = { ...slab, unnamedGrader: catalogSeedIds.dimensions.gradingCompany.optionIds.ags };
    const titled = (title: string) =>
      judge([listing({ title }, { product: null, certificate: "12345678", graded: "complete" })], [ags]);
    expect(titled("Dragonite AGS 9").choices).toMatchObject([{ itemId: "itm_slab" }]);
    for (const title of ["Dragonite FCG 9", "Dragonite 9"])
      expect(titled(title)).toMatchObject({ choices: [], skipped: [{ reason: "stock" }] });
  });

  it("leaves every other listing alone and says why", () => {
    const cases: [string, EbayLegacyListing, (readonly Stock[])?, (readonly EbayOffer[])?, (readonly string[])?][] = [
      ["labelled", listing({}, { variation: ebayVariation("their-own") })],
      ["variations", listing({ items: [item, { ...item, product: "568" }] })],
      ["variations", listing({ items: [{ ...item, variation: ebayVariation("one") }, item] })],
      ["format", listing({ format: "AUCTION" })],
      ["marketplace", listing({ marketplace: "EBAY_GB" })],
      ["on-hold", listing({ onHold: true })],
      ["lot", listing({ lotSize: 3 })],
      ["quantity", listing({}, { quantity: 0 })],
      ["quantity", listing({}, { quantity: null })],
      ["grading", listing({}, { graded: "partial" })],
      ["unmatched", listing({}, { product: "568" })],
      ["unmatched", listing({}, { product: null })],
      ["unmatched", listing(), []],
      ["stock", listing({}, { quantity: 2 })],
      ["stock", listing({}, { condition: "NEW_OTHER" })],
      ["several-items", listing(), [stock, { ...stock, itemId: "itm_b", listingId: "lst_b" }]],
      ["listed-twice", listing(), [stock], [{ ...offer, variation: ebayVariation("itm01A") }]],
      ["waiting", listing(), [stock], [], ["110123456789"]],
      ["unmatched", listing({ listingId: "legacy-1" })],
    ];
    for (const [reason, candidate, ...rest] of cases) {
      const list = judge([candidate], ...rest);
      expect(list.choices, reason).toEqual([]);
      expect(list.skipped, reason).toEqual([{ reason, count: 1, titles: ["Dragonite"] }]);
    }
  });

  it("gives no two listings the same item", () => {
    const list = judge([listing(), listing({ listingId: "110987654321" })]);
    expect(list.choices).toEqual([]);
    expect(list.skipped).toEqual([{ reason: "listed-twice", count: 2, titles: ["Dragonite", "Dragonite"] }]);
  });

  it("leaves a listing with variations alone even when it has only one, and any whose kind eBay did not name", () => {
    const [one, other] = [listing(), listing({ listingId: "110987654321" }, { product: "568" })];
    const copies = [stock, { ...stock, product: "568", itemId: "itm_b", listingId: "lst_b" }];
    expect(judge([one, other], copies, [], [], scope, ["110987654321"])).toMatchObject({
      choices: [{ listingId: "110987654321", label: "itmb" }],
      skipped: [{ reason: "variations", count: 1, titles: ["Dragonite"] }],
    });
    // It still counts as a second listing of the same card.
    expect(judge([one, { ...other, items: one.items }], copies, [], [], scope, ["110987654321"]).skipped).toEqual([
      { reason: "variations", count: 1, titles: ["Dragonite"] },
      { reason: "listed-twice", count: 1, titles: ["Dragonite"] },
    ]);
  });

  it("takes from eBay's answer only the listings it calls single", () => {
    const page = (listings: unknown) => ({ data: { sellerListingSearch: { activeListings: { listings } } } });
    const entry = (__typename: string, listingId: string) => ({ listingId, listing: { __typename, listingId } });
    expect(
      singleListings(
        page([entry("SingleSkuListing", "1"), entry("VariationListing", "2"), entry("Other", "3"), null, {}]),
      ),
    ).toEqual(["1"]);
    for (const body of [null, "text", {}, { data: null }, page(null), page("text"), page([{ listing: null }])])
      expect(singleListings(body)).toEqual([]);
  });

  it("leaves a listing the Inventory API already manages out of the list", () => {
    expect(judge([listing({ listingId: "555" })], [stock], [offer])).toMatchObject({ total: 0, skipped: [] });
  });

  it("names a choice so that any change to it, or to the seller's setup, names another", () => {
    const key = (...args: Parameters<typeof judge>) => judge(...args).choices[0]!.key;
    const before = judge([listing()]);
    expect(judge([listing()])).toEqual(before);
    const changes = [
      key([listing({ title: "Dragonite holo" })]),
      key([listing({}, { priceUsd: "16.00" })]),
      key([listing({}, { quantity: 2 })], [{ ...stock, quantity: 2 }]),
      key([listing()], [{ ...stock, itemId: "itm_other" }]),
      key([listing()], [{ ...stock, title: "Dragonite, renamed" }]),
      key([listing()], [stock], [], [], { ...scope, setupGeneration: 3 }),
      key([listing()], [stock], [], [], { ...scope, bindingId: "another-seller" }),
    ];
    expect(new Set([before.choices[0]!.key, ...changes]).size).toBe(changes.length + 1);
    // The proof covers the whole list.
    const more = [listing(), listing({ listingId: "110987654321" }, { product: "568" })];
    expect(judge(more, [stock, { ...stock, product: "568", itemId: "itm_b", listingId: "lst_b" }]).proof).not.toBe(
      before.proof,
    );
  });
});

describe("what a seller can ask for", () => {
  const key = "a".repeat(64);
  const confirm = { intent: "confirm", proof: key, listings: [key] };
  it("reads a list or confirms named listings of it", () => {
    expect(parseLabelCommand({ intent: "read" })).toEqual({ intent: "read" });
    expect(parseLabelCommand(confirm)).toEqual(confirm);
  });
  it("refuses anything else", () => {
    const many = Array.from({ length: 201 }, (_, index) => index.toString(16).padStart(64, "0"));
    for (const value of [
      null,
      [],
      "read",
      {},
      { intent: "read", listings: [] },
      { intent: "send" },
      { intent: "confirm" },
      { ...confirm, proof: "a" },
      { ...confirm, listings: [] },
      { ...confirm, listings: "all" },
      { ...confirm, listings: ["110123456789"] },
      { ...confirm, listings: [key, key] },
      { ...confirm, listings: many },
      { ...confirm, label: "mine" },
    ])
      expect(() => parseLabelCommand(value), JSON.stringify(value)?.slice(0, 80)).toThrow("invalid-selection");
    expect(parseLabelCommand({ ...confirm, listings: many.slice(1) })).toMatchObject({ intent: "confirm" });
  });
});

describe("what a listing read back says about its label", () => {
  const sent = { listingId: "110123456789", label: "itm01A", looks: 1 };
  const read = (looks: number, ...listings: EbayLegacyListing[]) =>
    settledStatus({ ...sent, looks }, new Map(listings.map((found) => [found.listingId, found])));
  it("settles only what the listing shows, and waits before calling a label missing", () => {
    expect(read(1, listing({}, { variation: ebayVariation("itm01A") }))).toBe("set");
    expect(read(1, listing({}, { variation: ebayVariation("their-own") }))).toBe("replaced");
    expect(read(1)).toBe("ended");
    expect(read(1, listing())).toBeNull();
    expect(read(readBackDelays.length, listing())).toBe("not-set");
  });
});
