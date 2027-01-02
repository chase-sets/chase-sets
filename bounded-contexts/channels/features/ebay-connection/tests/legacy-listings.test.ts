import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  activeListingsQuery,
  discoverLegacyListings,
  listingSearchUrl,
  requestEbayMove,
  migrateUrl,
  postEbayJson,
  type EbayPost,
} from "../api/legacy-discovery";
import { EbayAnswerRefused } from "../api/provider-answers";
import {
  censusDeferral,
  censusLimits,
  checksKept,
  type EbayLegacyListing,
  type LegacyCensus,
  type LegacyProgress,
} from "../domain/legacy-listings";
import { ebayConditionKey } from "../domain/condition";
import { matchEbayListings, parseMatchCommand, type EbayOffer, type Scan, type Stock } from "../domain/listing-matches";
import { grant } from "./setup-fixtures";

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
// What eBay refused in a search, as its schema has it: by type name, inside one result.
const refused = (...names: string[]) => ({
  status: 200,
  body: {
    data: {
      sellerListingSearch: {
        activeListings: {
          __typename: "SellerListingSearchInvalidInput",
          validationErrors: names.map((name) => ({ __typename: name })),
        },
      },
    },
  },
});
const cursorRefused = "SellerListingSearchInvalidPageCursorError";
const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
beforeEach(() => void warn.mockClear());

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
    const listings = await discoverLegacyListings(post, grant("token"), signal(), {
      save: async (p) => void saved.push(p),
    });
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
          condition: JSON.stringify(["USED_VERY_GOOD", ["40001", "400010"]]),
          certificate: null,
          graded: "none",
        },
      ],
    });
    expect(JSON.stringify(listings)).not.toContain("item-1");
    expect(post.mock.calls.map(([url, token]) => [url, token])).toEqual([
      [listingSearchUrl(grant()), "token"],
      [listingSearchUrl(grant()), "token"],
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
      (await discoverLegacyListings(resumed, grant("token"), signal(), { resume: saved[0], save: async () => {} })).map(
        (l) => l.listingId,
      ),
    ).toEqual(["1", "2", "3"]);
    expect(resumed).toHaveBeenCalledOnce();
    const done = poster([]);
    expect(
      await discoverLegacyListings(done, grant("token"), signal(), { resume: saved[1], save: async () => {} }),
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
    expect(await discoverLegacyListings(poster([empty]), grant("t"), signal())).toEqual([]);
  });

  it("retries a census that could hide a listing", async () => {
    const cases: { status: number; body: unknown }[][] = [
      [page([graphListing("1")], 2, "c1"), page([graphListing("2")], 3, null)],
      [page([graphListing("1")], 3, "c1"), page([graphListing("2")], 3, null)],
      [page([], 1, "c1")],
      [page([graphListing("1")], 1, "c1")],
      [page([graphListing("1")], 2, "c1"), page([graphListing("1", { marketplace: "EBAY_GB" })], 2, null)],
      [page([graphListing("1")], 6000, "c1")],
      [{ status: 500, body: {} }],
      [{ status: 429, body: {} }],
    ];
    for (const pages of cases)
      await expect(discoverLegacyListings(poster(pages), grant("t"), signal()), JSON.stringify(pages)).rejects.toThrow(
        "incomplete",
      );
    // An exact repeat on a later page collapses to one listing.
    expect(
      await discoverLegacyListings(
        poster([page([graphListing("1")], 2, "c1"), page([graphListing("1"), graphListing("2")], 2, null)]),
        grant(),
        signal(),
      ),
    ).toHaveLength(2);
  });

  it("starts over after an expired cursor instead of skipping ahead", async () => {
    const saved: LegacyProgress[] = [];
    const resume: LegacyProgress = { cursor: "c1", page: 1, total: 2, done: false, listings: [] };
    const save = async (p: LegacyProgress) => void saved.push(p);
    await expect(
      discoverLegacyListings(poster([refused(cursorRefused)]), grant("t"), signal(), { resume, save }),
    ).rejects.toThrow("incomplete");
    expect(saved).toEqual([{ cursor: null, page: 0, total: null, done: false, listings: [] }]);
    // Any other refusal is a request Chase Sets got wrong, on a later page too.
    for (const names of [[], ["PaginationPageSizeExceedError"], [cursorRefused, "PaginationPageSizeExceedError"]])
      await expect(
        discoverLegacyListings(poster([refused(...names)]), grant("t"), signal(), { resume, save }),
      ).rejects.toThrow("legacy-unreadable");
    expect(saved).toHaveLength(1);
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
              additionalInformation: null,
            },
            {
              conditionDescriptor: { conditionDescriptorId: "27502" },
              conditionDescriptorValues: [{ conditionDescriptorValueId: "275020" }],
              additionalInformation: null,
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
              additionalInformation: null,
            },
          ],
        },
      },
    });
    const raw = (id: string, values: string[]) =>
      graphListing(id, {
        sellerProduct: {
          title: "Raw",
          itemCondition: {
            conditionDescriptors: [
              {
                conditionDescriptor: { conditionDescriptorId: "40001" },
                conditionDescriptorValues: values.map((value) => ({ conditionDescriptorValueId: value })),
                additionalInformation: null,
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
      poster([
        page(
          [slab, partial, auction, variations, label, raw("raw", ["400015"]), raw("unclear", ["400015", "400016"])],
          7,
          null,
        ),
      ]),
      grant(),
      signal(),
    );
    const byId = new Map(listings.map((l) => [l.listingId, l]));
    expect(byId.get("slab")!.items[0]).toMatchObject({
      condition: ebayConditionKey({
        condition: "LIKE_NEW",
        descriptors: [
          ["27501", "275010"],
          ["27502", "275020"],
        ],
      }),
      certificate: "12345678",
      graded: "complete",
    });
    const conditionOf = (id: string) => byId.get(id)!.items[0]!.condition;
    expect(conditionOf("raw")).toBe(JSON.stringify(["USED_VERY_GOOD", ["40001", "400015"]]));
    // Two values for one descriptor name no condition any stock has.
    expect(conditionOf("unclear")).toBe(JSON.stringify(["USED_VERY_GOOD", ["40001", ""]]));
    // Descriptors on a listing with several variations describe no single card.
    expect(conditionOf("multi")).toBeNull();
    expect(byId.get("partial")!.items[0]).toMatchObject({ certificate: null, graded: "partial" });
    expect(byId.get("auction")!.format).toBe("AUCTION");
    expect(byId.get("multi")!.items.map((i) => i.variation)).toEqual([sha("item-a"), null]);
    expect(byId.get("label")!.items[0]!.variation).toBeNull();
  });
  it("reads nothing from an answer in a shape it does not recognize, and never retries it", async () => {
    const result = (activeListings: unknown) => ({
      status: 200,
      body: { data: { sellerListingSearch: { activeListings } } },
    });
    const listing = graphListing("1").listing;
    const item = listing.items[0]!;
    const cases: unknown[] = [
      { status: 403, body: {} },
      { status: 200, body: { errors: [{ message: "denied", extensions: { category: "REQUEST" } }], data: null } },
      { status: 200, body: { data: null } },
      { status: 200, body: { data: { sellerListingSearch: { activeListings: null } } } },
      { status: 200, body: { ...page([], 0, null).body, unexpected: true } },
      result({ __typename: "SellerListingSearchInvalidInput" }),
      result({ __typename: "SellerListingSearchInvalidInput", validationErrors: null }),
      // A cursor refusal on the first page is a request Chase Sets got wrong.
      refused(cursorRefused),
      result({ __typename: cursorRefused }),
      result({ __typename: "SellerListingsV2", listings: [], pagination: null }),
      result({ __typename: "SellerListings", listings: [graphListing("1")] }),
      result({ __typename: "SellerListings", listings: [graphListing("1")], pagination: { nextCursor: null } }),
      result({
        __typename: "SellerListings",
        listings: [graphListing("1")],
        pagination: { nextCursor: null, totalElements: null },
      }),
      page([{ listingId: "1", listing: null }], 1, null),
      page([{ listingId: "1", listing: { __typename: "AuctionListing", listingId: "1" } }], 1, null),
      page([{ ...graphListing("1"), extra: 1 }], 1, null),
      page([graphListing("1", { extra: 1 })], 1, null),
      page([{ listingId: "1", listing: { ...listing, marketplace: undefined } }], 1, null),
      page([{ listingId: "1", listing: { ...listing, listingId: "2" } }], 1, null),
      page([graphListing("1", { items: [] })], 1, null),
      page([graphListing("1", { listingTerms: null })], 1, null),
      page([graphListing("1", { sellerProduct: null })], 1, null),
      page([graphListing("1", { sellerProduct: { title: 7, itemCondition: null } })], 1, null),
      page(
        [graphListing("1", { sellerProduct: { title: "x", itemCondition: { conditionDescriptors: null } } })],
        1,
        null,
      ),
      page([graphListing("1", { items: [{ ...item, itemTerms: null }] })], 1, null),
      page(
        [graphListing("1", { items: [{ ...item, itemTerms: { ...item.itemTerms, availability: null } }] })],
        1,
        null,
      ),
      page(
        [graphListing("1", { items: [{ ...item, itemTerms: { ...item.itemTerms, pricingTerms: null } }] })],
        1,
        null,
      ),
      page(
        [
          graphListing("1", {
            items: [{ ...item, itemTerms: { ...item.itemTerms, availability: { quantityAvailable: -1 } } }],
          }),
        ],
        1,
        null,
      ),
      page([graphListing("1", { items: [{ ...item, sku: 5 }] })], 1, null),
      page(
        [graphListing("1", { items: [{ ...item, itemSellerProduct: { productIdentifiers: { ebayProduct: {} } } }] })],
        1,
        null,
      ),
    ];
    for (const answer of cases) {
      const post = poster([answer as { status: number; body: unknown }]);
      await expect(discoverLegacyListings(post, grant("t"), signal()), JSON.stringify(answer)).rejects.toThrow(
        "legacy-unreadable",
      );
      expect(post).toHaveBeenCalledOnce();
    }
  });

  // A GraphQL server answers a query its schema does not allow with errors and no data.
  it("asks with the argument eBay's schema names and for its refusals by type only", () => {
    expect(activeListingsQuery).toContain("activeListings(searchInput: $input)");
    expect(activeListingsQuery).toMatch(
      /\.\.\. on SellerListingSearchInvalidInput \{\s+validationErrors \{ __typename \}\s+\}/u,
    );
    expect(activeListingsQuery).not.toMatch(/errorCode|errorDescription|displayableErrorMessage/u);
  });

  it("says which part of an answer it could not read, and none of the seller's values", async () => {
    const listing = graphListing("1").listing;
    const denied = {
      message: "Unknown argument 'input' for Charizard 1",
      locations: [{ line: 3, column: 20 }],
      path: ["sellerListingSearch", "activeListings", 0],
      extensions: { classification: "ValidationError", code: "not a code: Charizard 1" },
    };
    const cases: [{ status: number; body: unknown }, string, string, string][] = [
      [
        { status: 200, body: { errors: [denied], data: null } },
        "legacy-unreadable",
        "errors",
        "unnamed ValidationError sellerListingSearch.activeListings.0 line 3",
      ],
      [
        { status: 403, body: { errors: [{ errorId: 1100, message: "Charizard 1" }] } },
        "legacy-unreadable",
        "status",
        "403: 1100",
      ],
      [{ status: 400, body: null }, "legacy-unreadable", "status", "400: no errors named"],
      [
        refused("PaginationPageSizeExceedError"),
        "legacy-unreadable",
        "validationErrors",
        "PaginationPageSizeExceedError",
      ],
      [
        page([graphListing("1", { sellerProduct: { title: 7, itemCondition: null } })], 1, null),
        "legacy-unreadable",
        "title",
        "number",
      ],
      [
        page([{ listingId: "1", listing: { ...listing, "Charizard 1": 1, marketplace: undefined } }], 1, null),
        "legacy-unreadable",
        "listing",
        "without [], with [unnamed]",
      ],
      [page([{ listingId: "1", listing: null }], 1, null), "legacy-unreadable", "listing", "null"],
      [page([graphListing("1")], 2, null), "incomplete", "listings", "1 of 2, the last page"],
      [{ status: 503, body: {} }, "incomplete", "status", "503"],
    ];
    for (const [answer, code, part, found] of cases) {
      warn.mockClear();
      await expect(discoverLegacyListings(poster([answer]), grant("t"), signal())).rejects.toThrow(code);
      expect(warn.mock.calls).toEqual([
        ["[channels] a seller's eBay listings could not be read", { code, page: 0, part, found }],
      ]);
    }
    warn.mockClear();
    const later = poster([page([graphListing("1")], 2, "c1"), { status: 429, body: {} }]);
    await expect(discoverLegacyListings(later, grant("t"), signal())).rejects.toThrow("incomplete");
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ page: 1, found: "429" }));
  });

  it("reads documented nullable fields, numeric amounts and a title with control characters", async () => {
    const listing = graphListing("1", {
      sellerProduct: { title: "Line\none", itemCondition: null },
      items: [
        {
          sku: null,
          itemSellerProduct: null,
          itemTerms: {
            availability: { quantityAvailable: null },
            pricingTerms: { fixedPrice: { original: { value: 7.5, currency: "USD" } } },
          },
        },
      ],
    });
    const [read] = await discoverLegacyListings(poster([page([listing], 1, null)]), grant("t"), signal());
    expect(read).toMatchObject({
      title: "Line one",
      items: [{ variation: null, product: null, quantity: null, priceUsd: "7.5", certificate: null, graded: "none" }],
    });
  });

  it("stops before a request once the check's reserved census calls are spent", async () => {
    const post = poster([page([graphListing("1")], 2, "c1")]);
    let left = 1;
    await expect(
      discoverLegacyListings(post, grant("t"), signal(), { save: async () => {}, spend: async () => left-- > 0 }),
    ).rejects.toThrow("census-deferred");
    expect(post).toHaveBeenCalledOnce();
  });

  it("names the marketplace only on Listing API requests", async () => {
    const fetches: { url: string; headers: Record<string, string> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
        fetches.push({ url, headers: init.headers });
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    try {
      await postEbayJson(listingSearchUrl(grant()), "t", {}, signal());
      await postEbayJson(migrateUrl(grant()), "t", {}, signal());
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetches.map(({ url, headers }) => [url, headers["X-EBAY-C-MARKETPLACE-ID"]])).toEqual([
      [listingSearchUrl(grant()), "EBAY_US"],
      [migrateUrl(grant()), undefined],
    ]);
  });
});

describe("the listing census budget", () => {
  const usage = { sinceScanSeconds: null, sellerChecks: 0, sellerCalls: 0, appCalls: 0 };
  it("stays well under eBay's daily Listing API limit and spaces each seller's scans", () => {
    expect(censusLimits.appCallsPerDay).toBeLessThanOrEqual(2500);
    expect(censusLimits.callsPerCheck * 3).toBeLessThan(censusLimits.appCallsPerDay);
    expect(censusDeferral(usage, "scan")).toBeNull();
    expect(
      censusDeferral({ ...usage, appCalls: censusLimits.appCallsPerDay - censusLimits.callsPerCheck }, "scan"),
    ).toBeNull();
    expect(
      censusDeferral({ ...usage, appCalls: censusLimits.appCallsPerDay - censusLimits.callsPerCheck + 1 }, "review"),
    ).toBe("app-daily");
    // Every seller has the day's number of checks, however many calls they take.
    const long = { ...usage, sellerCalls: 24 * 31 };
    expect(censusDeferral({ ...long, sellerChecks: 23 }, "manage")).toBeNull();
    expect(censusDeferral({ ...long, sellerChecks: 24 }, "manage")).toBe("seller-daily");
    expect(censusDeferral({ ...long, sellerChecks: 23 }, "adopt", censusLimits, 1)).toBe("seller-daily");
    // There are four times as many while they took fewer than ten calls for each of that number.
    expect(censusDeferral({ ...usage, sellerCalls: 239, sellerChecks: 95 }, "manage")).toBeNull();
    expect(censusDeferral({ ...usage, sellerCalls: 239, sellerChecks: 96 }, "manage")).toBe("seller-daily");
    expect(censusDeferral({ ...usage, sellerCalls: 240, sellerChecks: 24 }, "manage")).toBe("seller-daily");
    expect((["scan", "review", "adopt", "manage"] as const).map(checksKept)).toEqual([2, 2, 1, 0]);
  });
  it("leaves room for a move and for managing after every check it starts, whatever each of them costs", () => {
    const allowed = (intent: "scan" | "adopt" | "manage", sellerChecks: number, sellerCalls: number) =>
      censusDeferral({ ...usage, sellerChecks, sellerCalls }, intent, censusLimits, checksKept(intent)) === null;
    const most = censusLimits.callsPerCheck;
    for (let cost = 0; cost <= most; cost++) {
      let checks = 0;
      for (; allowed("scan", checks, checks * cost); checks++)
        for (const last of [cost, most]) {
          const calls = checks * cost + last;
          expect([
            cost,
            checks,
            allowed("adopt", checks + 1, calls),
            allowed("manage", checks + 2, calls + last),
          ]).toEqual([cost, checks, true, true]);
        }
      // The day's number is there at any cost.
      expect(checks).toBeGreaterThanOrEqual(22);
    }
    expect(censusDeferral({ ...usage, sinceScanSeconds: 10 }, "scan")).toBe("seller-cooldown");
    // A confirmation follows the seller's own preview, so only scans are spaced.
    expect(censusDeferral({ ...usage, sinceScanSeconds: 10 }, "adopt")).toBeNull();
    expect(censusDeferral({ ...usage, sinceScanSeconds: censusLimits.cooldownSeconds }, "scan")).toBeNull();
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
  const ask = (post: EbayPost, ids: readonly string[]) => requestEbayMove(post, grant("t"), ids, signal());
  const answered = { moved: [], refused: [], unclear: [], limited: false };

  it("names the listings in one request to the fixed address and reports each outcome", async () => {
    const ids = ["1", "2", "3", "4", "5"];
    const post = poster([
      { status: 207, body: { responses: [moved("1"), refused("2"), moved("3"), moved("4"), moved("5")] } },
    ]);
    expect(await ask(post, ids)).toEqual({
      ...answered,
      moved: ["1", "3", "4", "5"],
      refused: [{ listingId: "2", errorId: 25002 }],
    });
    expect(post.mock.calls.map(([url, , body]) => [url, body])).toEqual([
      [migrateUrl(grant()), { requests: ids.map((listingId) => ({ listingId })) }],
    ]);
  });

  it("treats a refused request as nothing moved, and a limited one as not asked", async () => {
    expect(await ask(poster([{ status: 400, body: { errors: [{ errorId: 25001 }] } }]), ["1", "2"])).toEqual({
      ...answered,
      refused: [
        { listingId: "1", errorId: 25001 },
        { listingId: "2", errorId: 25001 },
      ],
    });
    expect(await ask(poster([{ status: 429, body: {} }]), ["1", "2"])).toEqual({ ...answered, limited: true });
  });

  it.each(["", "slow down", '{"errors":['])("stops at eBay's request limit when its body is %j", async (body) => {
    vi.stubGlobal("fetch", async () => new Response(body, { status: 429 }));
    try {
      expect(await ask(postEbayJson, ["1", "2"])).toEqual({ ...answered, limited: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps what an unclear answer does say, and leaves only the other listings open", async () => {
    for (const [answer, outcome] of [
      [{ status: 500, body: {} }, { unclear: ["1", "2"] }],
      [
        { status: 200, body: { responses: [moved("1")] } },
        { moved: ["1"], unclear: ["2"] },
      ],
      // Answered twice, so neither answer counts.
      [{ status: 200, body: { responses: [moved("1"), refused("1")] } }, { unclear: ["1", "2"] }],
      [
        { status: 200, body: { responses: [moved("1"), moved("9")] } },
        { moved: ["1"], unclear: ["2"] },
      ],
      [
        { status: 200, body: { responses: [moved("1"), { ...moved("2"), inventoryItems: [{ sku: "x" }] }] } },
        { moved: ["1"], unclear: ["2"] },
      ],
      [
        { status: 207, body: { responses: [refused("1"), { listingId: "2", statusCode: 500 }] } },
        { refused: [{ listingId: "1", errorId: 25002 }], unclear: ["2"] },
      ],
      [
        { status: 200, body: { responses: ["1", moved("2")] } },
        { moved: ["2"], unclear: ["1"] },
      ],
    ] as const)
      expect(await ask(poster([answer]), ["1", "2"])).toEqual({ ...answered, ...outcome });
    const failing = vi.fn<EbayPost>(async () => {
      throw new Error("socket closed");
    });
    expect(await ask(failing, ["1"])).toEqual({ ...answered, unclear: ["1"] });
    expect(failing).toHaveBeenCalledOnce();
  });

  it("counts a listing as moved whenever eBay gives it an offer and a success, however it says so", async () => {
    const { statusCode: _, ...unsaid } = moved("1");
    const { listingId: __, ...unnamed } = moved("1");
    for (const [status, row] of [
      [201, moved("1")],
      [200, { ...moved("1"), statusCode: 201 }],
      [207, { ...moved("1"), warnings: [{ errorId: 25401 }], errors: [] }],
      [200, unsaid],
      [200, unnamed],
      [200, { ...moved("1"), listingId: 1, inventoryItems: [{ sku: "item-1", offerId: 900 }] }],
    ] as const)
      expect(await ask(poster([{ status, body: { responses: [row] } }]), ["1"])).toEqual({ ...answered, moved: ["1"] });
    // Without its number, an answer about two listings names neither.
    expect(await ask(poster([{ status: 200, body: { responses: [unnamed, moved("2")] } }]), ["1", "2"])).toEqual({
      ...answered,
      moved: ["2"],
      unclear: ["1"],
    });
  });

  it("reads each listing's own answer from a refused request that carries them", async () => {
    expect(await ask(poster([{ status: 400, body: { responses: [refused("1"), moved("2")] } }]), ["1", "2"])).toEqual({
      ...answered,
      moved: ["2"],
      refused: [{ listingId: "1", errorId: 25002 }],
    });
  });

  it("says which part of an unclear move answer stopped it, never a value", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const secret = { errorId: 25001, message: "SECRET title" };
      const failure =
        (error: Error): EbayPost =>
        async () => {
          throw error;
        };
      for (const [post, says] of [
        [poster([{ status: 500, body: { errors: [secret] } }]), { part: "status", status: 500, errorIds: "25001" }],
        [poster([{ status: 200, body: null }]), { part: "responses", found: "null" }],
        [poster([{ status: 200, body: { responses: [] } }]), { part: "responses", found: "0 of 1 listings" }],
        [
          poster([
            {
              status: 207,
              body: {
                responses: [{ listingId: "1", statusCode: 500, inventoryItems: [{ sku: "SECRET" }], errors: [secret] }],
              },
            },
          ]),
          {
            part: "statusCode",
            found: "500: listingId string, statusCode number, inventoryItems array, errors array; item: sku string",
            status: 207,
            errorIds: "25001",
          },
        ],
        [
          failure(new EbayAnswerRefused("invalid-provider-response", 200, [])),
          { part: "request", reason: "invalid-provider-response", status: 200, errorIds: "" },
        ],
        [failure(new TypeError("fetch failed for SECRET")), { part: "request", reason: "TypeError" }],
      ] as const) {
        warn.mockClear();
        expect(await ask(post, ["1"])).toEqual({ ...answered, unclear: ["1"] });
        expect(warn.mock.calls).toEqual([
          ["[channels] a move to eBay's Inventory API could not be confirmed", expect.objectContaining(says)],
        ]);
        expect(JSON.stringify(warn.mock.calls)).not.toContain("SECRET");
      }
    } finally {
      warn.mockRestore();
    }
  });
});

const scope = { connectionId: "conn", bindingId: "seller", setupGeneration: 2, writable: true };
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
      condition: null,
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

  it("lets the seller answer for one unknown listing and keeps asking about the others", () => {
    const [first, second] = ["first", "second"].map((id) => legacyListing(id, {}, { product: null }));
    const listed = census(first!, second!);
    const asked = scan([], [stock("item-x", null)], listed);
    const keys = asked.screen.legacy.rows.map((row) => row.dismissKey);
    expect(keys).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/), expect.stringMatching(/^[a-f0-9]{64}$/)]);
    expect(new Set(keys).size).toBe(2);
    const answer = (prior: typeof asked, choices: string[], confirmUnknown = false) =>
      matchEbayListings(
        scope,
        [],
        [stock("item-x", null)],
        prior.scan,
        { intent: "review", proof: prior.scan.proof, choices, confirmUnknown },
        listed,
      );
    const one = answer(asked, [keys[0]!]);
    expect(one.screen.legacy.rows).toMatchObject([
      { match: "unmatched", dismissKey: null },
      { match: "unknown", dismissKey: expect.any(String) },
    ]);
    expect(one.screen).toMatchObject({ unknown: 1, canReview: true, held: true });
    expect(one.scan.unidentified).toBe(true);
    // The answer lasts over the next check.
    expect(scan([], [stock("item-x", null)], listed, one.scan).screen.unknown).toBe(1);
    const both = answer(one, [one.screen.legacy.rows[1]!.dismissKey!]);
    expect(both.scan.unidentified).toBe(false);
    // One confirmation for all still works, also beside single answers.
    expect(answer(asked, [keys[0]!], true).scan.unidentified).toBe(false);
    // The same answer sent twice changes nothing, and one that fits no listing is refused.
    expect(answer(one, [keys[0]!]).scan).toEqual(one.scan);
    expect(() => answer(one, [sha("another listing")])).toThrow("generation-conflict");
  });

  it("recognizes a slab by its certificate, whatever eBay's product and custom label say", () => {
    const slab = (certificate: string, change: Partial<Stock> = {}) =>
      stock("slab-" + certificate, null, { certificate, graded: true, ...change });
    const listing = legacyListing("graded", {}, { certificate: "777", graded: "complete" });
    const result = scan([], [slab("777"), slab("778")], census(listing));
    expect(result.scan).toMatchObject({ heldItems: ["slab-777"], heldProducts: [], unidentified: false });
    expect(result.screen.legacy.rows).toMatchObject([{ match: "matched", matches: 1, blocker: null }]);
    expect(result.screen.legacy.adoptable).toBe(1);
    // A move is one way: a grade eBay has no equivalent for could never be linked afterwards.
    expect(scan([], [slab("777", { condition: null })], census(listing)).screen.legacy.rows).toMatchObject([
      { match: "matched", blocker: "stock", adoptKey: null },
    ]);
  });

  it("never moves a listing onto stock in another condition, grade or grader's slab", () => {
    const graded = (company: string, grade: string) =>
      JSON.stringify(["LIKE_NEW", ["27501", company], ["27502", grade]]);
    const [psa10, bgs9] = [graded("275010", "275020"), graded("275013", "275022")];
    const slab = (itemId: string, condition: string) =>
      stock(itemId, null, { condition, certificate: "777", graded: true });
    const listed = census(legacyListing("bgs", {}, { condition: bgs9, certificate: "777", graded: "complete" }));
    const only = scan([], [slab("psa", psa10)], listed);
    expect(only.screen.legacy.rows).toMatchObject([{ match: "matched", blocker: "stock", adoptKey: null }]);
    // Either copy could be the one on eBay, so both stay held while the exact one can move.
    const both = scan([], [slab("psa", psa10), slab("bgs", bgs9)], listed);
    expect(both.scan.heldItems).toEqual(["bgs", "psa"]);
    expect(both.screen.legacy).toMatchObject({ adoptable: 1, rows: [{ matches: 2, blocker: null }] });

    const raw = (value: string) => JSON.stringify(["USED_VERY_GOOD", ["40001", value]]);
    const blocker = (stocked: string, condition: string | null) =>
      scan([], [stock("raw", "epid-raw", { condition: stocked })], census(legacyListing("raw", {}, { condition })))
        .screen.legacy.rows[0]!.blocker;
    expect(blocker(raw("400010"), raw("400010"))).toBeNull();
    expect(blocker(raw("400010"), raw("400015"))).toBe("stock");
    expect(blocker(raw("400010"), null)).toBe("stock");
    expect(blocker("NEW", null)).toBeNull();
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
    const items = [stock("mine", "epid-ok")];
    const first = scan([], items, listings);
    const key = first.screen.legacy.rows[0]!.adoptKey!;
    const adopt = (proof: string, choices: string[], legacy = listings, target = scope) =>
      matchEbayListings(target, [], items, first.scan, { intent: "adopt", proof, choices, confirm: true }, legacy);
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
    expect(scan([], items, listings).screen.legacy.rows[0]!.adoptKey).toBe(key);
    expect(
      matchEbayListings({ ...scope, writable: false }, [], items, null, { intent: "scan" }, listings).screen.legacy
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

  it("links a slab by its certificate wherever its listing ships from, and other cards only where they are", () => {
    const slab = stock("slab", null, { graded: true, certificate: "777" });
    const elsewhere = { ...offer, product: null, certificate: "777", location: "ebay-created-location" };
    expect(scan([elsewhere], [slab], census()).screen.rows[0]!.status).toBe("linked");
    for (const other of [{ certificate: "778" }, { condition: "NEW" }, { quantity: 2 }])
      expect(scan([elsewhere], [{ ...slab, ...other }], census()).screen.rows[0]!.status).not.toBe("linked");
    // Text that is no number names no card.
    expect(
      scan([{ ...elsewhere, certificate: "N/A" }], [{ ...slab, certificate: "N/A" }], census()).screen.rows[0]!.status,
    ).not.toBe("linked");
  });

  it("never moves a listing whose SKU, product or copy is already on another live eBay listing", () => {
    const blocker = (offers: EbayOffer[], items: Stock[], ...listings: EbayLegacyListing[]) =>
      scan(offers, items, census(...listings)).screen.legacy.rows.map((row) => [row.title, row.blocker, row.adoptKey]);
    const items = [stock("one", "epid-a"), stock("two", "epid-b")];
    // The Inventory API already sells the same SKU, or the same product under another listing ID.
    expect(blocker([{ ...offer, variation: sha("sku-a") }], items, legacyListing("a"))).toEqual([
      ["Seller Hub a", "listed-twice", null],
    ]);
    expect(blocker([{ ...offer, product: "epid-a" }], items, legacyListing("a"))).toEqual([
      ["Seller Hub a", "listed-twice", null],
    ]);
    // An offer identified only by the item ID it uses as a SKU is the same copy.
    expect(blocker([{ ...offer, product: null, variation: sha("one") }], items, legacyListing("a"))).toEqual([
      ["Seller Hub a", "listed-twice", null],
    ]);
    // Two listings outside the Inventory API for one product or one SKU both stay.
    expect(
      blocker([], items, legacyListing("a"), legacyListing("b", {}, { product: "epid-a" })).map((row) => row[1]),
    ).toEqual(["listed-twice", "listed-twice"]);
    expect(
      blocker([], items, legacyListing("a"), legacyListing("b", {}, { variation: sha("sku-a") })).map((row) => row[1]),
    ).toEqual(["listed-twice", "listed-twice"]);
    // Unrelated listings of other products still move.
    expect(blocker([offer], items, legacyListing("a"), legacyListing("b")).map((row) => row[1])).toEqual([null, null]);
  });

  it("moves two slabs of one product when their certificates differ", () => {
    const slabs = [
      stock("psa-1", "epid-a", { graded: true, certificate: "111" }),
      stock("psa-2", "epid-a", { graded: true, certificate: "222" }),
    ];
    const rows = scan(
      [],
      slabs,
      census(
        legacyListing("a", {}, { certificate: "111", graded: "complete" }),
        legacyListing("b", {}, { product: "epid-a", certificate: "222", graded: "complete" }),
      ),
    ).screen.legacy.rows;
    expect(rows.map((row) => [row.blocker, row.adoptKey !== null])).toEqual([
      [null, true],
      [null, true],
    ]);
  });

  it("holds a listing whose eBay product is not exactly in the seller's inventory", () => {
    const result = scan([], [stock("other", "epid-other")], census(legacyListing("unknown")));
    expect(result.screen.legacy.rows).toEqual([
      expect.objectContaining({ match: "missing", matches: 0, blocker: "unmatched", adoptKey: null }),
    ]);
    expect(result.scan).toMatchObject({ heldProducts: ["epid-unknown"], unidentified: false });
    expect(result.screen).toMatchObject({ held: true, unknown: 0 });
    // Without a product or a SKU naming a Chase Sets item, the listing is a question, not a move.
    const unnamed = scan([], [], census(legacyListing("x", {}, { product: null }))).screen.legacy.rows[0]!;
    expect(unnamed).toMatchObject({ match: "unknown", blocker: "unmatched", adoptKey: null });
  });

  it("holds a listing when the inventory does not have this copy in the listed quantity and grade", () => {
    const rows = (items: Stock[], item = {}) =>
      scan([], items, census(legacyListing("a", {}, item))).screen.legacy.rows.map((row) => [
        row.blocker,
        row.matches,
        row.adoptKey,
      ]);
    expect(rows([stock("one", "epid-a", { quantity: 2 })])).toEqual([["stock", 1, null]]);
    expect(rows([stock("one", "epid-a")], { certificate: "55", graded: "complete" })).toEqual([["stock", 1, null]]);
    expect(
      rows([stock("one", "epid-a", { graded: true, certificate: "56" })], { certificate: "55", graded: "complete" }),
    ).toEqual([["stock", 1, null]]);
  });

  it("moves nothing when the census was unreadable or deferred, and holds the stock", () => {
    for (const status of ["unreadable", "deferred"] as const) {
      const result = scan([], [stock("one", "epid-a")], { status });
      expect(result.screen.legacy).toEqual({ census: status, adoptable: 0, rows: [] });
      expect(result.screen.held).toBe(true);
      expect(result.scan.legacy).toBe(status);
      expect(() =>
        matchEbayListings(
          scope,
          [],
          [stock("one", "epid-a")],
          result.scan,
          { intent: "adopt", proof: result.scan.proof, choices: [sha("x")], confirm: true },
          { status },
        ),
      ).toThrow("generation-conflict");
    }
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
      { intent: "adopt", proof, choices: Array.from({ length: 51 }, (_, i) => sha(String(i))), confirm: true },
      { intent: "adopt", proof, choices: [proof], confirm: "yes" },
      { intent: "adopt", proof, choices: [proof], confirm: true, extra: 1 },
      { intent: "review", proof, choices: [], confirm: true },
    ])
      expect(() => parseMatchCommand(body), JSON.stringify(body)).toThrow("invalid-selection");
  });
});
