import { describe, expect, it } from "vitest";
import { discoverEbayOffers } from "../api/listing-discovery";
import type { EbayLegacyItem, EbayLegacyListing, LegacyCensus } from "../domain/legacy-listings";
import { matchEbayListings, type Assignment, type EbayOffer, type Stock } from "../domain/listing-matches";
import { describeEbayOffers, missingEbayFacts } from "../domain/offer-details";
import { ebayVariation } from "../domain/sku";
import { grant } from "./setup-fixtures";

const slabKey = JSON.stringify(["LIKE_NEW", ["27501", "275010"], ["27502", "275022"]]);
const rawKey = JSON.stringify(["USED_VERY_GOOD", ["40001", "400010"]]);

/** The Inventory API's answers for a listing it was handed: no card details, and the quantity on the item only. */
const movedItem = {
  sku: "itm01A",
  condition: "LIKE_NEW",
  product: { title: "Dragonite" },
  availability: { shipToLocationAvailability: { quantity: 1 } },
};
const movedOffer = {
  sku: "itm01A",
  offerId: "900",
  listing: { listingId: "123", listingStatus: "ACTIVE", soldQuantity: 0 },
  status: "PUBLISHED",
  pricingSummary: { price: { currency: "USD", value: "28.0" } },
  format: "FIXED_PRICE",
  marketplaceId: "EBAY_US",
  merchantLocationKey: "made-by-ebay",
};
const observe = async (item: object = {}, offer: object = {}) => {
  const [seen] = await discoverEbayOffers(
    async (url) =>
      url.includes("inventory_item")
        ? { total: 1, inventoryItems: [{ ...movedItem, ...item }] }
        : { total: 1, offers: [{ ...movedOffer, ...offer }] },
    grant("fake"),
    AbortSignal.timeout(2000),
  );
  return seen!;
};
const slab: EbayLegacyItem = {
  variation: ebayVariation("itm01A"),
  product: null,
  quantity: 1,
  priceUsd: "28.00",
  condition: slabKey,
  certificate: "81234567",
  graded: "complete",
};
const search = (item: Partial<EbayLegacyItem> = {}, listing: Partial<EbayLegacyListing> = {}): LegacyCensus => ({
  status: "complete",
  listings: [
    {
      listingId: "123",
      title: "Dragonite",
      format: "FIXED_PRICE",
      marketplace: "EBAY_US",
      onHold: false,
      lotSize: null,
      items: [{ ...slab, ...item }],
      ...listing,
    },
  ],
});
const describeOne = (offer: EbayOffer, census: LegacyCensus, assigned: readonly Assignment[] = []) =>
  describeEbayOffers([offer], census, "conn", assigned)[0]!;
const stock: Stock = {
  listingId: "listing",
  itemId: "itm_01-A",
  revision: "1",
  product: null,
  location: "warehouse-1",
  condition: slabKey,
  graded: true,
  certificate: "81234567",
  quantity: 1,
  priceUsd: "28.00",
  title: "Dragonite",
  subtitle: null,
};
const scope = { connectionId: "conn", bindingId: "seller", generation: 1, setupGeneration: 1, writable: true };
const check = (offer: EbayOffer, census: LegacyCensus) =>
  matchEbayListings(scope, [offer], [stock], null, { intent: "scan" }, census);

describe("eBay offers the Inventory API describes only partly", () => {
  it("links a moved slab by what the same check's listing search says of it", async () => {
    const seen = await observe();
    expect(seen).toMatchObject({ quantity: 1, priceUsd: "28.0", certificate: null, condition: "LIKE_NEW" });
    const described = describeOne(seen, search());
    expect(described).toMatchObject({ certificate: "81234567", condition: slabKey, supported: true });
    expect(check(described, search()).screen).toMatchObject({ linked: 1, pending: 1, rows: [{ status: "linked" }] });
    expect(missingEbayFacts([described])).toBeNull();
  });

  it("shows the listing search's title when the Inventory API gives none that can be shown", async () => {
    const shown = async (title: unknown, census: LegacyCensus) => {
      const seen = describeOne(await observe({ product: { title } }), census);
      return check(seen, census).screen.rows[0]!.title;
    };
    for (const title of [undefined, null, "", "Dragonite\t"]) {
      expect(await shown(title, search({}, { title: "Dragonite 4/102" }))).toBe("Dragonite 4/102");
      expect(await shown(title, search({}, { title: null }))).toBeNull();
      expect(await shown(title, search({}, { listingId: "124" }))).toBeNull();
      expect(await shown(title, { status: "unreadable" })).toBeNull();
    }
    expect(await shown("Dragonite", search({}, { title: "Dragonite 4/102" }))).toBe("Dragonite");
    // It is only shown: what the seller reviewed or dismissed does not depend on it.
    const seen = describeOne(await observe({ product: {} }), search());
    expect(check(seen, search({}, { title: "Another" })).scan.proof).toBe(check(seen, search()).scan.proof);
  });

  it("takes the quantity eBay shows: the offer's, the item's, or the smaller of both", async () => {
    const general = (quantity: unknown) => ({ availability: { shipToLocationAvailability: { quantity } } });
    for (const [offered, stocked, shown] of [
      [undefined, 1, 1],
      [null, 4, 4],
      [3, 5, 3],
      [5, 3, 3],
      [2, undefined, 2],
      [undefined, undefined, null],
      [undefined, "1", null],
      // An answer that can't be read says nothing, so the item does not stand in for it.
      ["1", 1, null],
    ] as const)
      expect((await observe(general(stocked), { availableQuantity: offered })).quantity).toBe(shown);
    for (const availability of [undefined, null, "none", {}, { shipToLocationAvailability: null }])
      expect((await observe({ availability })).quantity).toBeNull();
    const unread = await observe({ availability: undefined });
    expect(unread).toMatchObject({ supported: false, blockers: ["quantity-missing"] });
    expect(await observe(general(0))).toMatchObject({ quantity: 0, soldOut: true, supported: false });
  });

  it("completes a slab that states its grader and grade without the certificate", async () => {
    const conditionDescriptors = [
      { name: "27502", values: ["275022"] },
      { name: "27501", values: ["275010"] },
    ];
    const seen = await observe({ conditionDescriptors });
    expect(seen).toMatchObject({ supported: false, blockers: ["certificate"] });
    expect(describeOne(seen, search())).toMatchObject({ certificate: "81234567", supported: true });
    const other = JSON.stringify(["LIKE_NEW", ["27501", "275010"], ["27502", "275020"]]);
    expect(describeOne(seen, search({ condition: other }))).toMatchObject({
      certificate: null,
      supported: false,
      blockers: ["certificate", "contradiction"],
    });
  });

  it("never replaces what the Inventory API said", async () => {
    const full = await observe({
      conditionDescriptors: [
        { name: "27501", values: ["275010"] },
        { name: "27502", values: ["275022"] },
        { name: "27503", additionalInfo: "11111111" },
      ],
    });
    expect(describeOne(full, search())).toEqual(full);
    const raw = await observe({ condition: "USED_VERY_GOOD" });
    expect(describeOne(raw, search())).toMatchObject({
      condition: "USED_VERY_GOOD",
      certificate: null,
      supported: false,
      blockers: ["contradiction"],
    });
    expect(describeOne(raw, search({ condition: rawKey, certificate: null, graded: "none" }))).toMatchObject({
      condition: rawKey,
      supported: true,
    });
    const sealed = await observe({ condition: "NEW" });
    expect(describeOne(sealed, search())).toMatchObject({ supported: false, blockers: ["contradiction"] });
  });

  it("links nothing when the listing search can't say what the card is", async () => {
    const seen = await observe();
    for (const census of [
      { status: "needs-access" },
      { status: "unreadable" },
      { status: "deferred" },
      { status: "complete", listings: [] },
      search({}, { listingId: "124" }),
      search({ variation: ebayVariation("another") }),
      search({ variation: null }),
      search({}, { items: [slab, { ...slab, variation: ebayVariation("second") }] }),
    ] satisfies LegacyCensus[]) {
      const described = describeOne(seen, census);
      expect(described).toMatchObject({ supported: false, certificate: null, blockers: ["descriptors"] });
      expect(check(described, census).screen).toMatchObject({ linked: 0 });
    }
    for (const [item, blocker] of [
      [{ graded: "partial", certificate: null }, "grading"],
      [{ condition: JSON.stringify(["LIKE_NEW", ["27501", "275010"], ["27502", "275022"], ["40009", ""]]) }, "grading"],
    ] as const)
      expect(describeOne(seen, search(item))).toMatchObject({ supported: false, blockers: [blocker] });
    // Both sources agree that this is no graded or rated card, and a sealed box needs no such details.
    const none = search({ condition: null, certificate: null, graded: "none" });
    expect(describeOne(seen, none)).toMatchObject({ supported: true, condition: "LIKE_NEW" });
    const sealed = await observe({ condition: "NEW" });
    expect(describeOne(sealed, { status: "needs-access" })).toMatchObject({ supported: true, condition: "NEW" });
  });

  it("refuses several copies under one certificate", async () => {
    const seen = await observe({ availability: { shipToLocationAvailability: { quantity: 2 } } });
    expect(describeOne(seen, search())).toMatchObject({ supported: false, blockers: ["copies"] });
  });

  it("keeps a managed listing managed, whatever the listing search can say", async () => {
    const linked = check(describeOne(await observe(), search()), search());
    const manage = matchEbayListings(
      scope,
      [describeOne(await observe(), search())],
      [stock],
      linked.scan,
      { intent: "manage", proof: linked.scan.proof, choices: [] },
      search(),
    );
    const { assigned } = manage.scan;
    expect(assigned).toMatchObject([{ managed: true }]);
    const soldOut = await observe({ availability: { shipToLocationAvailability: { quantity: 0 } } });
    const numberless = await observe({
      conditionDescriptors: [
        { name: "27502", values: ["275022"] },
        { name: "27501", values: ["275010"] },
      ],
    });
    for (const seen of [await observe(), soldOut, numberless])
      for (const census of [
        { status: "deferred" },
        { status: "complete", listings: [] },
        search({ condition: rawKey, certificate: null, graded: "none" }),
        search(),
      ] satisfies LegacyCensus[]) {
        const described = describeOne(seen, census, assigned);
        const next = matchEbayListings(scope, [described], [stock], manage.scan, { intent: "scan" }, census);
        expect(next.screen.rows).toMatchObject([{ status: "managed" }]);
        expect(next.ended).toEqual([]);
      }
    // A link the seller has not confirmed, or one of another connection, gets no such trust.
    expect(describeOne(await observe(), { status: "deferred" }, linked.scan.assigned).supported).toBe(false);
    expect(describeEbayOffers([await observe()], { status: "deferred" }, "another", assigned)[0]!.supported).toBe(
      false,
    );
  });

  it("says why a listing can't be managed, and only counts and names for the log", async () => {
    const seen = await observe({ availability: undefined });
    const described = describeOne(seen, { status: "deferred" });
    expect(described.blockers).toEqual(["quantity-missing", "descriptors"]);
    expect(check(described, { status: "deferred" }).screen.rows).toMatchObject([
      { status: "unsupported", blocker: "quantity-missing" },
    ]);
    expect(missingEbayFacts([described, { ...described, offerId: "901" }])).toEqual({
      listings: 2,
      missing: "descriptors 2, quantity-missing 2",
      quantities: "offer absent + item absent + search not read 2",
    });
    // An auction or a sold-out listing lacks nothing.
    const auction = await observe({ condition: "NEW" }, { format: "AUCTION" });
    expect(auction).toMatchObject({ supported: false, blockers: ["format"] });
    expect(missingEbayFacts([auction, { ...described, ended: true }])).toBeNull();
  });

  it("answers a review of the same facts, whatever is noted beside them", async () => {
    const described = describeOne(await observe(), search());
    const { undescribed: _undescribed, blockers: _blockers, ...bare } = described;
    expect(check(described, search()).scan.proof).toBe(check(bare, search()).scan.proof);
    const { unknownQuantity: _unknown, ...unnoted } = await observe({ availability: undefined });
    const noted = describeOne(await observe({ availability: undefined }), { status: "deferred" });
    expect(noted.unknownQuantity).toBeDefined();
    expect(check(noted, search()).scan.proof).toBe(check({ ...unnoted, blockers: ["quantity"] }, search()).scan.proof);
  });
});

describe("a quantity the Inventory API leaves out", () => {
  const bare = { availability: undefined };

  it("is the listing search's when that says one is left, for a slab and for an ungraded card", async () => {
    const seen = await observe(bare);
    expect(seen).toMatchObject({ quantity: null, supported: false });
    const described = describeOne(seen, search());
    expect(described).toMatchObject({ quantity: 1, certificate: "81234567", supported: true });
    expect(described).not.toHaveProperty("unknownQuantity");
    expect(check(described, search()).screen).toMatchObject({ linked: 1, rows: [{ status: "linked", quantity: 1 }] });
    expect(missingEbayFacts([described])).toBeNull();
    const raw = await observe({ ...bare, condition: "USED_VERY_GOOD" }, { availableQuantity: null });
    expect(describeOne(raw, search({ condition: rawKey, certificate: null, graded: "none" }))).toMatchObject({
      quantity: 1,
      condition: rawKey,
      supported: true,
    });
  });

  it("stays unknown whenever the search does not plainly say so of the same listing", async () => {
    const seen = await observe(bare);
    const slabbed = await observe({
      ...bare,
      conditionDescriptors: [
        { name: "27501", values: ["275010"] },
        { name: "27502", values: ["275022"] },
        { name: "27503", additionalInfo: "81234567" },
      ],
    });
    for (const [census, why] of [
      [{ status: "needs-access" }, "not read"],
      [{ status: "unreadable" }, "not read"],
      [{ status: "deferred" }, "not read"],
      [{ status: "complete", listings: [] }, "no such item"],
      [search({}, { listingId: "124" }), "no such item"],
      [search({ variation: ebayVariation("another") }), "no such item"],
      [search({ variation: null }), "no such item"],
      [search({}, { items: [slab, { ...slab, variation: ebayVariation("second") }] }), "no such item"],
      [search({ quantity: null }), "absent"],
      [search({ quantity: 0 }), "not one"],
      [search({ quantity: 2 }), "not one"],
    ] satisfies [LegacyCensus, string][])
      for (const offer of [seen, slabbed]) {
        const described = describeOne(offer, census);
        expect(described).toMatchObject({ quantity: null, supported: false, unknownQuantity: { search: why } });
        expect(described.blockers![0]).toBe("quantity-missing");
        expect(check(described, census).screen).toMatchObject({ linked: 0, held: true });
      }
  });

  it("is not taken from the search for a listing that is over, not active or a lot", async () => {
    for (const [offer, blockers] of [
      [{ status: "UNPUBLISHED" }, ["ended", "quantity-missing"]],
      [{ listing: { listingId: "123", listingStatus: "OUT_OF_STOCK" } }, ["inactive", "quantity-missing"]],
    ] as const) {
      const described = describeOne(await observe(bare, offer), search());
      expect(described).toMatchObject({ quantity: null, supported: false, blockers });
    }
    const lot = await observe(bare, { lotSize: 5 });
    expect(describeOne(lot, search())).toMatchObject({ supported: false, blockers: ["lot"] });
  });

  it("is taken from the search for a graded card only when eBay counts no sale of it", async () => {
    for (const [soldQuantity, why] of [
      [1, "sold before"],
      [undefined, "sold unknown"],
      [null, "sold unknown"],
      ["0", "sold unknown"],
    ] as const) {
      const listing = { listingId: "123", listingStatus: "ACTIVE", soldQuantity };
      const sold = describeOne(await observe(bare, { listing }), search());
      expect(sold).toMatchObject({ quantity: null, supported: false, unknownQuantity: { search: why } });
      const raw = search({ condition: rawKey, certificate: null, graded: "none" });
      expect(describeOne(await observe({ ...bare, condition: "USED_VERY_GOOD" }, { listing }), raw)).toMatchObject({
        quantity: 1,
        supported: true,
      });
    }
  });

  it("is not the same as one that is there and can't be read", async () => {
    const general = (quantity: unknown) => ({ availability: { shipToLocationAvailability: { quantity } } });
    for (const [item, offered, parts] of [
      [bare, "1", { offer: "unreadable", item: "absent" }],
      [general("1"), undefined, { offer: "absent", item: "unreadable" }],
      [general(-1), undefined, { offer: "absent", item: "unreadable" }],
      [general(1), -1, { offer: "unreadable", item: "read" }],
      [{ availability: "none" }, undefined, { offer: "absent", item: "unreadable" }],
      [{ availability: { shipToLocationAvailability: [] } }, undefined, { offer: "absent", item: "unreadable" }],
    ] as const) {
      const described = describeOne(await observe(item, { availableQuantity: offered }), search());
      expect(described).toMatchObject({ supported: false, blockers: ["quantity"], unknownQuantity: parts });
    }
  });

  it("is told to the log by the names of what was missing, never by a number", async () => {
    const elsewhere = {
      availability: {
        shipToLocationAvailability: {
          availabilityDistributions: [{ merchantLocationKey: "warehouse-7", quantity: 7 }],
          allocationByFormat: { fixedPrice: 7 },
        },
      },
    };
    const offers = [
      describeOne(await observe(elsewhere), search({ quantity: 7 })),
      describeOne(await observe(bare, { availableQuantity: "7" }), search()),
    ];
    const logged = missingEbayFacts(offers)!;
    expect(logged).toEqual({
      listings: 2,
      missing: "quantity 1, quantity-missing 1",
      quantities:
        "offer absent + item absent + search not one + availabilityDistributions + allocationByFormat 1, " +
        "offer unreadable + item absent + search read 1",
    });
    expect(JSON.stringify(logged)).not.toMatch(/7|Dragonite|123|itm01A/u);
  });
});
