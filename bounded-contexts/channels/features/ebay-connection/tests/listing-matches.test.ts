import { describe, expect, it, vi } from "vitest";
import { discoverEbayOffers } from "../api/listing-discovery";
import { matchEbayListings, parseChoices, type EbayOffer, type Stock } from "../domain/listing-matches";
import { channelListingEventCodec } from "../../listing-composition/domain/codecs";
import { evolveChannelListing, initialChannelListingAggregateState } from "../../listing-composition/domain/link";
import { composeChannelListingPublication } from "../../listing-composition/domain/compose";
import { listingInput, publishedLink } from "../../listing-composition/tests/test-support";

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
const item: Stock = {
  listingId: "listing",
  itemId: "item",
  revision: "2:1:1:1",
  title: "Dragonite",
  subtitle: "Fossil",
  quantity: 1,
  priceUsd: "14.00",
  product: "567",
  condition: "LIKE_NEW",
  certificate: null,
  location: "store",
  graded: false,
};
const second = { ...item, listingId: "listing-2", itemId: "item-2", priceUsd: "16.00" };
const other = { ...offer, offerId: "901", variation: "b".repeat(64) };
const match = (offers: EbayOffer[], stock: Stock[], choices: string[] = []) =>
  matchEbayListings(scope, offers, stock, [], choices, true);

describe("existing eBay listing matches", () => {
  it("links a unique identity, never reports a push, and reads its own write on replay", () => {
    const { links, screen, scan } = match([offer], [item]);
    expect(screen).toMatchObject({ found: 1, linked: 1, exact: 0, needsReview: 0, untouched: 0 });
    expect(links).toEqual([
      expect.objectContaining({
        connectionId: "conn",
        listingId: "listing",
        inventoryItemId: "item",
        externalListingId: "123",
        externalOfferId: "900",
        variation: offer.variation,
      }),
    ]);
    const event = channelListingEventCodec.decode(
      channelListingEventCodec.encode({ type: "channels.channel-listing.existing-linked", data: links[0]! }),
    );
    expect(evolveChannelListing(initialChannelListingAggregateState, event)).toMatchObject({
      externalListingId: "123",
      externalOfferId: "900",
      publishState: "blocked",
      lastPushedQuantity: null,
      lastDesiredIntent: null,
    });
    expect(matchEbayListings(scope, [offer], [item], links, [], true)).toEqual({ screen, scan, links: [] });
    expect(matchEbayListings(scope, [], [item], links, [], true)).toMatchObject({
      links: [],
      screen: { found: 0 },
      scan: { heldItems: ["item"] },
    });
    expect(matchEbayListings(scope, [other], [item], links, [], true).links).toEqual([]);
    expect(matchEbayListings({ ...scope, connectionId: "new" }, [offer], [item], links, [], true).links).toEqual([]);
  });

  it("shows a read-only preview, and makes no guess when a printing, condition, location, certificate or count differs", () => {
    expect(matchEbayListings(scope, [offer], [item], [], [], false)).toMatchObject({ links: [], screen: { exact: 1 } });
    for (const mismatch of [
      { product: "568" },
      { condition: "NEW" },
      { location: "other" },
      { quantity: 2 },
      { graded: true },
      { certificate: "1234" },
    ]) {
      expect(match([offer], [{ ...item, ...mismatch }])).toMatchObject({
        links: [],
        screen: { untouched: 1, rows: [{ status: "unmatched" }] },
      });
    }
    expect(match([{ ...offer, supported: false }], [item]).screen.rows[0]?.status).toBe("unsupported");
    expect(matchEbayListings({ ...scope, writable: false }, [offer], [item], [], [], true)).toMatchObject({
      links: [],
      screen: { needsAccess: true, untouched: 1 },
    });
    expect(match([offer], []).screen.rows[0]?.status).toBe("unmatched");
  });

  it("keeps variations distinct and asks once for competing inventory, in either direction", () => {
    const two = match([offer, { ...other, product: "998" }], [item, { ...second, product: "998" }]);
    expect(two.screen.linked).toBe(2);
    expect(two.links.map((link) => link.externalOfferId)).toEqual(["900", "901"]);
    const review = match([offer, other], [item, second]);
    expect(review.screen.needsReview).toBe(2);
    expect(review.links).toHaveLength(0);
    const keys = review.screen.rows.map((row, i) => row.choices[i]!.key);
    const saved = match([offer, other], [item, second], keys);
    expect(saved.screen.linked).toBe(2);
    expect(matchEbayListings(scope, [offer, other], [item, second], saved.links, keys, true).links).toEqual([]);
    expect(() =>
      match(
        [offer, other],
        [item, second],
        review.screen.rows.map((row) => row.choices[0]!.key),
      ),
    ).toThrow("invalid-selection");
    expect(() =>
      match(
        [offer, other],
        [item, second],
        review.screen.rows[0]!.choices.map((choice) => choice.key),
      ),
    ).toThrow("invalid-selection");
    const one = match([offer, other], [item]);
    expect(one.screen.needsReview).toBe(2);
    expect(match([offer, other], [item], [one.screen.rows[1]!.choices[0]!.key]).screen).toMatchObject({
      linked: 1,
      untouched: 1,
    });
  });

  it("refuses replay under another binding, grant, setup, revision or offer and rejects hand-written authorities", () => {
    const key = match([offer], [item, second]).screen.rows[0]!.choices[0]!.key;
    for (const changed of [
      { bindingId: "other" },
      { connectionId: "other" },
      { generation: 2 },
      { setupGeneration: 3 },
    ]) {
      expect(() => matchEbayListings({ ...scope, ...changed }, [offer], [item, second], [], [key], true)).toThrow(
        "generation-conflict",
      );
    }
    expect(() => match([offer], [{ ...item, revision: "3" }, second], [key])).toThrow("generation-conflict");
    expect(() => match([other], [item, second], [key])).toThrow("generation-conflict");
    for (const body of [null, [], { choices: [key, key] }, { choices: ["listing"] }, { choices: [], offerId: "123" }])
      expect(() => parseChoices(body)).toThrow("invalid-selection");
    expect(parseChoices({ choices: [key] })).toEqual([key]);
  });

  it("never chooses between two listings for the same certificate or repeated variation", () => {
    const slab = { ...item, certificate: "123456", graded: true };
    const graded = { ...offer, certificate: slab.certificate };
    expect(match([graded], [slab]).screen.linked).toBe(1);
    for (const repeated of [
      [graded, { ...graded, listingId: "456", offerId: "901", supported: false }],
      [offer, { ...offer, offerId: "901" }],
    ]) {
      expect(match(repeated, [item, slab])).toMatchObject({
        links: [],
        screen: { rows: [{ status: "duplicate" }, { status: "duplicate" }] },
      });
    }
  });

  it("scopes unresolved matches to the competing items and releases stock once matched", () => {
    const review = match([offer], [item, second]);
    expect(review.scan).toMatchObject({
      connectionId: scope.connectionId,
      heldItems: ["item", "item-2"],
      assigned: [],
    });
    expect(match([offer], [item, second], [review.screen.rows[0]!.choices[1]!.key]).scan).toMatchObject({
      heldItems: [],
      heldProducts: [],
      assigned: [{ itemId: "item-2", listingId: "listing-2" }],
    });
    expect(match([offer], []).scan.heldProducts).toEqual(["567"]);
    expect(match([], [item]).scan).toMatchObject({ heldItems: [], heldProducts: [], assigned: [] });
  });
  it("blocks only outstanding scans and competing matches, without delisting linked stock", () => {
    const input = listingInput();
    const connection = { ...input.connection, providerKey: "ebay", publicationScopeState: { kind: "stale" as const } };
    for (const link of [
      input.link,
      { kind: "existing", state: publishedLink({ externalOfferId: null }) } as const,
      { kind: "existing", state: publishedLink() } as const,
    ])
      expect(composeChannelListingPublication({ ...input, connection, link })).toEqual({
        kind: "blocked",
        reasons: ["provider-scope-not-current"],
      });
    expect(
      composeChannelListingPublication({
        ...input,
        connection: { ...connection, publicationScopeState: { kind: "current" } },
        link: { kind: "none" },
      }),
    ).toMatchObject({ kind: "publishable", intent: "publish" });
    expect(
      composeChannelListingPublication({
        ...input,
        connection: { ...connection, publicationScopeState: { kind: "current" } },
        link: { kind: "existing", state: publishedLink() },
      }),
    ).toMatchObject({ kind: "publishable", intent: "update" });
    expect(
      composeChannelListingPublication({
        ...input,
        connection: { ...connection, connectionId: "elsewhere", publicationScopeState: { kind: "not-applicable" } },
      }),
    ).toMatchObject({ kind: "publishable", intent: "publish" });
    expect(composeChannelListingPublication(input)).toMatchObject({ kind: "publishable", intent: "publish" });
  });
});

const inventory = { sku: "a /+#", product: { epid: "567", title: "Dragonite" }, condition: "LIKE_NEW" };
const published = {
  sku: inventory.sku,
  offerId: "900",
  listing: { listingId: "123", listingStatus: "ACTIVE" },
  status: "PUBLISHED",
  availableQuantity: 1,
  pricingSummary: { price: { currency: "USD", value: "15.00" } },
  format: "FIXED_PRICE",
  marketplaceId: "EBAY_US",
  merchantLocationKey: "store",
};
const discover = (first: unknown, second: unknown) =>
  discoverEbayOffers(
    async (url) => (url.includes("inventory_item") ? first : second),
    "fake",
    AbortSignal.timeout(2000),
  );
const items = { total: 1, inventoryItems: [inventory] },
  offers = { total: 1, offers: [published] };

describe("Sandbox inventory and offer observations", () => {
  it("uses fixed-origin read addresses, encodes seller SKUs, and never returns a token or raw SKU", async () => {
    const read = vi.fn(async (url: string) => (url.includes("inventory_item") ? items : offers));
    const result = await discoverEbayOffers(read, "synthetic-token", AbortSignal.timeout(1000));
    expect(read.mock.calls.map((call) => call[0])).toEqual([
      "https://api.sandbox.ebay.com/sell/inventory/v1/inventory_item?limit=100&offset=0",
      "https://api.sandbox.ebay.com/sell/inventory/v1/offer?sku=a+%2F%2B%23&limit=100&offset=0",
    ]);
    expect(result).toEqual([{ ...offer, variation: expect.stringMatching(/^[a-f0-9]{64}$/u) }]);
    expect(JSON.stringify(result)).not.toContain(inventory.sku);
    expect(JSON.stringify(result)).not.toContain("synthetic-token");
  });
  it("refuses incomplete or mixed pages and does not follow provider links", async () => {
    for (const [first, second] of [
      [{ ...items, total: 2 }, offers],
      [items, { ...offers, next: "https://example.invalid/" }],
      [{ total: 2, inventoryItems: [inventory, inventory] }, offers],
      [items, { total: 2, offers: [published, published] }],
      [items, { total: 1, offers: [{ ...published, sku: "foreign" }] }],
      [items, { ...offers, size: 0 }],
      [items, {}],
    ])
      await expect(discover(first, second)).rejects.toThrow("incomplete");
    expect(await discover({ total: 0 }, {})).toEqual([]);
  });
  it("retains unsupported formats for display and refuses incomplete or multi-copy slabs", async () => {
    for (const change of [
      { format: "AUCTION" },
      { marketplaceId: "EBAY_CA" },
      { listing: { ...published.listing, listingOnHold: true } },
      { lotSize: 2 },
    ])
      expect((await discover(items, { total: 1, offers: [{ ...published, ...change }] }))[0]?.supported).toBe(false);
    const graded = {
      ...inventory,
      conditionDescriptors: [
        { name: "27501", values: ["275010"] },
        { name: "27502", values: ["275020"] },
        { name: "27503", additionalInfo: "#001234" },
      ],
    };
    expect((await discover({ ...items, inventoryItems: [graded] }, offers))[0]).toMatchObject({
      certificate: "001234",
      supported: true,
    });
    expect(
      (
        await discover(
          { ...items, inventoryItems: [graded] },
          { total: 1, offers: [{ ...published, availableQuantity: 2 }] },
        )
      )[0]?.supported,
    ).toBe(false);
    expect(
      (
        await discover(
          { ...items, inventoryItems: [{ ...graded, conditionDescriptors: graded.conditionDescriptors.slice(0, 2) }] },
          offers,
        )
      )[0]?.supported,
    ).toBe(false);
  });
});
