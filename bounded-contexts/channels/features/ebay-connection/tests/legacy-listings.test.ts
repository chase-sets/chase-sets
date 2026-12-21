import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  activeListingsQuery,
  discoverLegacyListings,
  listingSearchUrl,
  migrateEbayListings,
  migrateUrl,
  type EbayPost,
} from "../api/legacy-discovery";
import type { EbayLegacyListing, LegacyCensus, LegacyProgress } from "../domain/legacy-listings";
import { matchEbayListings, parseMatchCommand, type EbayOffer, type Scan, type Stock } from "../domain/listing-matches";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const signal = () => AbortSignal.timeout(5000);

// Shapes follow eBay's Listing API (GraphQL) reference for sellerListingSearch:
// SellerListings { listings: [ListingReference], pagination: PaginationOutput }.
function graphListing(id: string, change: Record<string, unknown> = {}) {
  return {
    listingId: id,
    listing: {
      __typename: "SingleSkuListing",
      listingId: id,
      marketplace: "EBAY_US",
      listingOnHoldPolicies: null,
      listingTerms: { listingFormat: "FIXED_PRICE", lotSize: null },
      sellerProduct: {
        title: "Charizard " + id,
        itemCondition: {
          conditionDescriptors: [
            {
              conditionDescriptor: { conditionDescriptorId: "40001" },
              conditionDescriptorValues: [{ conditionDescriptorValueId: "400010" }],
              additionalInformation: null,
            },
          ],
        },
      },
      items: [
        {
          sku: "item-" + id,
          itemSellerProduct: { productIdentifiers: { ebayProduct: { productId: "epid-" + id } } },
          itemTerms: {
            availability: { quantityAvailable: 1 },
            pricingTerms: { fixedPrice: { original: { value: "12.50", currency: "USD" } } },
          },
        },
      ],
      ...change,
    },
  };
}
const page = (listings: unknown[], total: number, nextCursor: string | null) => ({
  status: 200,
  body: {
    data: {
      sellerListingSearch: {
        activeListings: { __typename: "SellerListings", listings, pagination: { nextCursor, totalElements: total } },
      },
    },
  },
});
function poster(pages: { status: number; body: unknown }[]) {
  return vi.fn<EbayPost>(async () => {
    const next = pages.shift();
    if (!next) throw new Error("unexpected request");
    return next;
  });
}

describe("listing census of listings made outside the Inventory API", () => {
  it("walks fixed-address cursor pages, keeps the seller's SKU private and resumes from the saved cursor", async () => {
    const saved: LegacyProgress[] = [];
    const post = poster([page([graphListing("1"), graphListing("2")], 3, "c1"), page([graphListing("3")], 3, null)]);
    const listings = await discoverLegacyListings(post, "token", signal(), { save: async (p) => void saved.push(p) });
    expect(listings.map((l) => l.listingId)).toEqual(["1", "2", "3"]);
    expect(listings[0]).toEqual({
      listingId: "1",
      title: "Charizard 1",
      format: "FIXED_PRICE",
      marketplace: "EBAY_US",
      onHold: false,
      lotSize: null,
      items: [
        {
          variation: sha("item-1"),
          product: "epid-1",
          quantity: 1,
          priceUsd: "12.50",
          certificate: null,
          graded: "none",
        },
      ],
    });
    expect(JSON.stringify(listings)).not.toContain("item-1");
    expect(post.mock.calls.map(([url, token]) => [url, token])).toEqual([
      [listingSearchUrl, "token"],
      [listingSearchUrl, "token"],
    ]);
    expect(post.mock.calls[0]![2]).toEqual({
      query: activeListingsQuery,
      variables: { input: { pagination: { maxPageSize: 200 } } },
    });
    expect(post.mock.calls[1]![2]).toMatchObject({
      variables: { input: { pagination: { pageCursor: "c1", pageIndex: 1 } } },
    });
    expect(saved.map((p) => [p.page, p.cursor, p.done, p.listings.length])).toEqual([
      [1, "c1", false, 2],
      [2, null, true, 3],
    ]);
    const resumed = poster([page([graphListing("3")], 3, null)]);
    expect(
      (await discoverLegacyListings(resumed, "token", signal(), { resume: saved[0], save: async () => {} })).map(
        (l) => l.listingId,
      ),
    ).toEqual(["1", "2", "3"]);
    expect(resumed).toHaveBeenCalledOnce();
    const done = poster([]);
    expect(
      await discoverLegacyListings(done, "token", signal(), { resume: saved[1], save: async () => {} }),
    ).toHaveLength(3);
    expect(done).not.toHaveBeenCalled();
  });

  it("reads an empty census only from a first page without pagination", async () => {
    const empty = {
      status: 200,
      body: {
        data: {
          sellerListingSearch: { activeListings: { __typename: "SellerListings", listings: null, pagination: null } },
        },
      },
    };
    expect(await discoverLegacyListings(poster([empty]), "t", signal())).toEqual([]);
  });

  it("refuses a census that could hide a listing", async () => {
    const cases: { status: number; body: unknown }[][] = [
      [page([graphListing("1")], 2, "c1"), page([graphListing("2")], 3, null)],
      [page([graphListing("1")], 3, "c1"), page([graphListing("2")], 3, null)],
      [page([], 1, "c1")],
      [page([graphListing("1")], 1, "c1")],
      [page([graphListing("1")], 2, "c1"), page([graphListing("1", { marketplace: "EBAY_GB" })], 2, null)],
      [page([graphListing("1")], 6000, "c1")],
      [{ status: 200, body: { errors: [{ message: "denied" }], data: null } }],
      [{ status: 500, body: {} }],
      [
        {
          status: 200,
          body: {
            data: {
              sellerListingSearch: {
                activeListings: {
                  __typename: "SellerListingSearchInvalidInput",
                  errorCode: "SELLER_LISTING_SEARCH_INVALID_INPUT",
                },
              },
            },
          },
        },
      ],
      [page([{ listingId: "1", listing: { ...graphListing("1").listing, listingId: "2" } }], 1, null)],
      [page([graphListing("1", { items: [] })], 1, null)],
    ];
    for (const pages of cases)
      await expect(discoverLegacyListings(poster(pages), "t", signal()), JSON.stringify(pages)).rejects.toThrow(
        "incomplete",
      );
    // An exact repeat on a later page collapses to one listing.
    expect(
      await discoverLegacyListings(
        poster([page([graphListing("1")], 2, "c1"), page([graphListing("1"), graphListing("2")], 2, null)]),
        "t",
        signal(),
      ),
    ).toHaveLength(2);
  });

  it("starts over after an expired cursor instead of skipping ahead", async () => {
    const saved: LegacyProgress[] = [];
    const expired = {
      status: 200,
      body: {
        data: {
          sellerListingSearch: {
            activeListings: { __typename: "SellerListingSearchInvalidPageCursorError", errorCode: "INVALID_CURSOR" },
          },
        },
      },
    };
    const resume: LegacyProgress = { cursor: "c1", page: 1, total: 2, done: false, listings: [] };
    await expect(
      discoverLegacyListings(poster([expired]), "t", signal(), { resume, save: async (p) => void saved.push(p) }),
    ).rejects.toThrow("incomplete");
    expect(saved).toEqual([{ cursor: null, page: 0, total: null, done: false, listings: [] }]);
  });

  it("reads graded slabs, auctions, variations and listings without a custom label", async () => {
    const slab = graphListing("slab", {
      sellerProduct: {
        title: "PSA 10",
        itemCondition: {
          conditionDescriptors: [
            {
              conditionDescriptor: { conditionDescriptorId: "27501" },
              conditionDescriptorValues: [{ conditionDescriptorValueId: "275010" }],
            },
            {
              conditionDescriptor: { conditionDescriptorId: "27502" },
              conditionDescriptorValues: [{ conditionDescriptorValueId: "275020" }],
            },
            {
              conditionDescriptor: { conditionDescriptorId: "27503" },
              conditionDescriptorValues: [],
              additionalInformation: "# 1234 5678",
            },
          ],
        },
      },
    });
    const partial = graphListing("partial", {
      sellerProduct: {
        title: "Grade only",
        itemCondition: {
          conditionDescriptors: [
            {
              conditionDescriptor: { conditionDescriptorId: "27502" },
              conditionDescriptorValues: [{ conditionDescriptorValueId: "275020" }],
            },
          ],
        },
      },
    });
    const auction = graphListing("auction", { listingTerms: { listingFormat: "AUCTION", lotSize: null } });
    const variations = {
      listingId: "multi",
      listing: {
        ...graphListing("multi").listing,
        __typename: "VariationListing",
        items: [graphListing("a").listing.items[0], { ...graphListing("b").listing.items[0], sku: null }],
      },
    };
    const label = graphListing("label", { items: [{ ...graphListing("label").listing.items[0], sku: null }] });
    const listings = await discoverLegacyListings(
      poster([page([slab, partial, auction, variations, label], 5, null)]),
      "t",
      signal(),
    );
    const byId = new Map(listings.map((l) => [l.listingId, l]));
    expect(byId.get("slab")!.items[0]).toMatchObject({ certificate: "12345678", graded: "complete" });
    expect(byId.get("partial")!.items[0]).toMatchObject({ certificate: null, graded: "partial" });
    expect(byId.get("auction")!.format).toBe("AUCTION");
    expect(byId.get("multi")!.items.map((i) => i.variation)).toEqual([sha("item-a"), null]);
    expect(byId.get("label")!.items[0]!.variation).toBeNull();
  });
});

describe("moving a listing into the Inventory API", () => {
  const moved = (listingId: string) => ({
    listingId,
    marketplaceId: "EBAY_US",
    statusCode: 200,
    inventoryItems: [{ sku: "item-" + listingId, offerId: "offer-" + listingId }],
  });
  const refused = (listingId: string) => ({
    listingId,
    statusCode: 400,
    errors: [{ errorId: 25002, message: "Business policies are required" }],
    inventoryItems: [{ sku: "item-" + listingId }],
  });
  const ids = ["1", "2", "3", "4", "5", "6", "7"];

  it("sends at most five listings per request to the fixed address and reports each outcome", async () => {
    const post = poster([
      { status: 207, body: { responses: [moved("1"), refused("2"), moved("3"), moved("4"), moved("5")] } },
      { status: 200, body: { responses: [moved("6"), moved("7")] } },
    ]);
    expect(await migrateEbayListings(post, "token", ids, signal())).toEqual({
      moved: ["1", "3", "4", "5", "6", "7"],
      refused: [{ listingId: "2", errorId: 25002 }],
    });
    expect(post.mock.calls.map(([url, , body]) => [url, body])).toEqual([
      [migrateUrl, { requests: ids.slice(0, 5).map((listingId) => ({ listingId })) }],
      [migrateUrl, { requests: [{ listingId: "6" }, { listingId: "7" }] }],
    ]);
  });

  it("treats a refused request as nothing moved and anything uncertain as never to be repeated", async () => {
    expect(
      await migrateEbayListings(
        poster([{ status: 400, body: { errors: [{ errorId: 25001 }] } }]),
        "t",
        ["1", "2"],
        signal(),
      ),
    ).toEqual({
      moved: [],
      refused: [
        { listingId: "1", errorId: 25001 },
        { listingId: "2", errorId: 25001 },
      ],
    });
    expect(await migrateEbayListings(poster([{ status: 429, body: {} }]), "t", ids, signal())).toEqual({
      moved: [],
      refused: ids.map((listingId) => ({ listingId, errorId: null })),
    });
    for (const answer of [
      { status: 500, body: {} },
      { status: 200, body: { responses: [moved("1")] } },
      { status: 200, body: { responses: [moved("1"), moved("1")] } },
      { status: 200, body: { responses: [moved("1"), { ...moved("9") }] } },
      { status: 200, body: { responses: [moved("1"), { ...moved("2"), inventoryItems: [{ sku: "x" }] }] } },
      { status: 207, body: { responses: [moved("1"), { listingId: "2", statusCode: 500 }] } },
    ])
      await expect(migrateEbayListings(poster([answer]), "t", ["1", "2"], signal())).rejects.toThrow(
        "adoption-uncertain",
      );
    const failing = vi.fn<EbayPost>(async () => {
      throw new Error("socket closed");
    });
    await expect(migrateEbayListings(failing, "t", ["1"], signal())).rejects.toThrow("adoption-uncertain");
    expect(failing).toHaveBeenCalledOnce();
  });
});

const scope = { connectionId: "conn", bindingId: "seller", generation: 1, setupGeneration: 2, writable: true };
const offer: EbayOffer = {
  listingId: "123",
  offerId: "900",
  variation: "a".repeat(64),
  title: "Dragonite",
  quantity: 1,
  priceUsd: "15.00",
  product: "567",
  condition: "LIKE_NEW",
  certificate: null,
  location: "store",
  supported: true,
};
const stock = (itemId: string, product: string | null, change: Partial<Stock> = {}): Stock => ({
  listingId: "listing-" + itemId,
  itemId,
  revision: "1",
  title: "Card " + itemId,
  subtitle: null,
  quantity: 1,
  priceUsd: "14.00",
  product,
  condition: "LIKE_NEW",
  certificate: null,
  location: "store",
  graded: false,
  ...change,
});
const legacyListing = (listingId: string, change: Partial<EbayLegacyListing> = {}, item = {}): EbayLegacyListing => ({
  listingId,
  title: "Seller Hub " + listingId,
  format: "FIXED_PRICE",
  marketplace: "EBAY_US",
  onHold: false,
  lotSize: null,
  items: [
    {
      variation: sha("sku-" + listingId),
      product: "epid-" + listingId,
      quantity: 1,
      priceUsd: "10.00",
      certificate: null,
      graded: "none",
      ...item,
    },
  ],
  ...change,
});
const census = (...listings: EbayLegacyListing[]): LegacyCensus => ({ status: "complete", listings });
const scan = (offers: EbayOffer[], items: Stock[], legacy: LegacyCensus, previous: Scan | null = null) =>
  matchEbayListings(scope, offers, items, previous, { intent: "scan" }, legacy);

describe("matching listings made outside the Inventory API", () => {
  it("holds matching stock and products, never links or ends them, and names why a listing stays on eBay", () => {
    const listings = [
      legacyListing("ok"),
      legacyListing("auction", { format: "AUCTION" }),
      legacyListing("gb", { marketplace: "EBAY_GB" }),
      legacyListing("held", { onHold: true }),
      legacyListing("lot", { lotSize: 4 }),
      legacyListing("label", {}, { variation: null }),
      legacyListing("multi", { items: [legacyListing("a").items[0]!, legacyListing("b").items[0]!] }),
      legacyListing("price", {}, { priceUsd: null }),
      legacyListing("slab", {}, { certificate: "9", graded: "partial" }),
      legacyListing("count", {}, { quantity: 0 }),
    ];
    const items = [stock("mine", "epid-ok"), stock("free", "other")];
    const result = scan([], items, census(...listings));
    expect(result.scan).toMatchObject({
      heldItems: ["mine"],
      unidentified: false,
      assigned: [],
      legacy: "complete",
    });
    expect(result.scan.heldProducts).toEqual(
      ["auction", "gb", "held", "lot", "label", "a", "b", "price", "slab", "count"].map((id) => "epid-" + id).sort(),
    );
    expect(result.ended).toEqual([]);
    expect(result.screen.held).toBe(true);
    expect(
      result.screen.legacy.rows.map((row) => [row.title, row.blocker, row.adoptKey !== null, row.matches]),
    ).toEqual([
      ["Seller Hub ok", null, true, 1],
      ["Seller Hub auction", "format", false, 0],
      ["Seller Hub gb", "marketplace", false, 0],
      ["Seller Hub held", "on-hold", false, 0],
      ["Seller Hub lot", "lot", false, 0],
      ["Seller Hub label", "missing-sku", false, 0],
      ["Seller Hub multi", "variations", false, 0],
      ["Seller Hub price", "price", false, 0],
      ["Seller Hub slab", "grading", false, 0],
      ["Seller Hub count", "quantity", false, 0],
    ]);
    expect(result.screen.legacy).toMatchObject({ census: "complete", adoptable: 1 });
    // A listing that disappears from the census is never read as a sale.
    const gone = scan([], items, census(), { ...result.scan, legacy: "complete" });
    expect(gone.ended).toEqual([]);
    expect(gone.scan).toMatchObject({ heldItems: [], heldProducts: [] });
  });

  it("identifies stock by its own item ID used as the custom label, and asks about anything unknown", () => {
    const mine = legacyListing("own", {}, { product: null, variation: sha("item-x") });
    const unknown = legacyListing("unknown", {}, { product: null });
    const result = scan([], [stock("item-x", null)], census(mine, unknown));
    expect(result.scan).toMatchObject({ heldItems: ["item-x"], heldProducts: [], unidentified: true });
    expect(result.screen).toMatchObject({ unknown: 1, canReview: true });
    expect(result.screen.legacy.rows.map((row) => row.match)).toEqual(["matched", "unknown"]);
    const confirmed = matchEbayListings(
      scope,
      [],
      [stock("item-x", null)],
      result.scan,
      { intent: "review", proof: result.scan.proof, choices: [], confirmUnknown: true },
      census(mine, unknown),
    );
    expect(confirmed.scan.unidentified).toBe(false);
    expect(confirmed.screen.legacy.rows.map((row) => row.match)).toEqual(["matched", "unmatched"]);
    expect(scan([], [stock("item-x", null)], census(mine, unknown), confirmed.scan).scan.unidentified).toBe(false);
  });

  it("flags one slab listed both through the Inventory API and outside it", () => {
    const slab = { ...offer, certificate: "777", product: "epid-slab" };
    const result = scan([slab], [], census(legacyListing("dup", {}, { certificate: "777", graded: "complete" })));
    expect(result.screen.rows).toEqual([expect.objectContaining({ status: "duplicate" })]);
    expect(result.screen.legacy.rows).toEqual([expect.objectContaining({ blocker: "duplicate", adoptKey: null })]);
  });

  it("ignores a census listing the Inventory API already reports and keeps earlier proofs when there are none", () => {
    const item = stock("item", "567");
    const empty = scan([offer], [item], census());
    expect(scan([offer], [item], census(legacyListing("123"))).screen.legacy.rows).toEqual([]);
    expect(scan([offer], [item], census(legacyListing("123"))).scan.proof).toBe(empty.scan.proof);
    expect(scan([offer], [item], { status: "needs-access" }).scan).toMatchObject({
      proof: empty.scan.proof,
      legacy: "needs-access",
    });
    expect(scan([offer], [item], { status: "needs-access" }).screen).toMatchObject({ held: true });
  });

  it("moves only listings the seller chose from the current preview, and only when writable", () => {
    const listings = census(legacyListing("ok"), legacyListing("auction", { format: "AUCTION" }));
    const first = scan([], [], listings);
    const key = first.screen.legacy.rows[0]!.adoptKey!;
    const adopt = (proof: string, choices: string[], legacy = listings, target = scope) =>
      matchEbayListings(target, [], [], first.scan, { intent: "adopt", proof, choices, confirm: true }, legacy);
    const chosen = adopt(first.scan.proof, [key]);
    expect(chosen.adopt).toEqual(["ok"]);
    expect(chosen.approved).toEqual([]);
    expect(chosen.scan.proof).toBe(first.scan.proof);
    expect(() => adopt("f".repeat(64), [key])).toThrow("generation-conflict");
    expect(() => adopt(first.scan.proof, ["e".repeat(64)])).toThrow("generation-conflict");
    expect(() => adopt(first.scan.proof, [key], census(legacyListing("ok", {}, { priceUsd: "11.00" })))).toThrow(
      "generation-conflict",
    );
    expect(() => adopt(first.scan.proof, [key], listings, { ...scope, writable: false })).toThrow(
      "generation-conflict",
    );
    expect(scan([], [], listings).screen.legacy.rows[0]!.adoptKey).toBe(key);
    expect(
      matchEbayListings({ ...scope, writable: false }, [], [], null, { intent: "scan" }, listings).screen.legacy
        .rows[0]!.adoptKey,
    ).toBeNull();
  });

  it("links a moved listing's offer despite the location eBay created for the move", () => {
    const item = stock("item", "567");
    const migrated = { ...offer, location: "ebay-created-location" };
    expect(scan([migrated], [item], census()).screen.rows[0]!.status).not.toBe("linked");
    const adopted: Scan = { ...scan([], [item], census(legacyListing("123"))).scan, adopted: ["123"] };
    const next = scan([migrated], [item], census(), adopted);
    expect(next.screen.rows[0]!.status).toBe("linked");
    expect(next.scan.adopted).toEqual(["123"]);
    // Once the listing is gone from both reads, the marker goes too.
    expect(scan([], [item], census(), next.scan).scan).not.toHaveProperty("adopted");
  });

  it("parses a move confirmation strictly", () => {
    const proof = "a".repeat(64);
    expect(parseMatchCommand({ intent: "adopt", proof, choices: [proof], confirm: true })).toEqual({
      intent: "adopt",
      proof,
      choices: [proof],
      confirm: true,
    });
    expect(() => parseMatchCommand({ intent: "adopt", proof, choices: [proof], confirm: false })).toThrow(
      "move-unconfirmed",
    );
    for (const body of [
      { intent: "adopt", proof, choices: [proof] },
      { intent: "adopt", proof, choices: [], confirm: true },
      { intent: "adopt", proof, choices: [proof, proof], confirm: true },
      { intent: "adopt", proof, choices: Array.from({ length: 26 }, (_, i) => sha(String(i))), confirm: true },
      { intent: "adopt", proof, choices: [proof], confirm: "yes" },
      { intent: "adopt", proof, choices: [proof], confirm: true, extra: 1 },
      { intent: "review", proof, choices: [], confirm: true },
    ])
      expect(() => parseMatchCommand(body), JSON.stringify(body)).toThrow("invalid-selection");
  });
});
