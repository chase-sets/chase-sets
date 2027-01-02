import { catalogSeedIds } from "@chase-sets/catalog-seed/ids";
import { describe, expect, it, vi } from "vitest";
import { discoverEbayOffers } from "../api/listing-discovery";
import { EbayAnswerRefused } from "../api/provider-answers";
import type { ListingCheckpoint as Checkpoint } from "../domain/listing-matches";
import { matchEbayListings, parseMatchCommand, type Scan, type EbayOffer, type Stock } from "../domain/listing-matches";
import type { LegacyCensus } from "../domain/legacy-listings";
import { channelListingEventCodec } from "../../listing-composition/domain/codecs";
import { evolveChannelListing, initialChannelListingAggregateState } from "../../listing-composition/domain/link";
import { composeChannelListingPublication } from "../../listing-composition/domain/compose";
import { listingInput, publishedLink } from "../../listing-composition/tests/test-support";
import { grant } from "./setup-fixtures";

const scope = { connectionId: "conn", bindingId: "seller", setupGeneration: 2, writable: true };
const complete: LegacyCensus = { status: "complete", listings: [] };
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
const scan = (offers: EbayOffer[], stock: Stock[], previous: Scan | null = null, target = scope) =>
  matchEbayListings(target, offers, stock, previous, { intent: "scan" }, complete);
const match = (offers: EbayOffer[], stock: Stock[], choices?: string[]) => {
  const initial = scan(offers, stock);
  return choices
    ? matchEbayListings(
        scope,
        offers,
        stock,
        initial.scan,
        {
          intent: "review",
          proof: initial.screen.proof,
          choices,
          confirmUnknown: true,
        },
        complete,
      )
    : initial;
};
const manage = (prior: Scan, offers = [offer], stock = [item]) =>
  matchEbayListings(scope, offers, stock, prior, { intent: "manage", proof: prior.proof, choices: [] }, complete);

describe("existing eBay listing matches", () => {
  it("lets the seller answer for one unknown offer alone", () => {
    const offers = [
      { ...offer, product: null },
      { ...other, listingId: "124", product: null },
    ];
    const asked = scan(offers, []);
    expect(asked.screen.rows).toMatchObject([
      { status: "unknown", leaveKey: null, dismissKey: expect.any(String) },
      { status: "unknown", leaveKey: null, dismissKey: expect.any(String) },
    ]);
    const one = matchEbayListings(
      scope,
      offers,
      [],
      asked.scan,
      { intent: "review", proof: asked.screen.proof, choices: [asked.screen.rows[1]!.dismissKey!] },
      complete,
    );
    expect(one.screen.rows).toMatchObject([{ status: "unknown" }, { status: "unmatched", dismissKey: null }]);
    expect(one.scan.unidentified).toBe(true);
    expect(one.scan.dismissed).toHaveLength(1);
  });

  it("asks again when the only title an unknown offer is shown with changes", () => {
    const offers = [{ ...offer, title: null, product: null }];
    const titled = (title: string): LegacyCensus => ({
      status: "complete",
      listings: [
        {
          listingId: offer.listingId,
          title,
          format: "FIXED_PRICE",
          marketplace: "EBAY_US",
          onHold: false,
          lotSize: null,
          items: [],
        },
      ],
    });
    const run = (title: string, prior: Scan | null, command: Parameters<typeof matchEbayListings>[4]) =>
      matchEbayListings(scope, offers, [], prior, command, titled(title));
    const asked = run("Card A", null, { intent: "scan" });
    expect(asked.screen.rows).toMatchObject([{ title: "Card A", status: "unknown" }]);
    const choices = [asked.screen.rows[0]!.dismissKey!];
    const answer = { intent: "review", proof: asked.scan.proof, choices } as const;
    const answered = run("Card A", asked.scan, answer);
    expect(answered.scan.unidentified).toBe(false);
    expect(run("Card A", answered.scan, { intent: "scan" }).scan.unidentified).toBe(false);
    // An answer given to the old title, or stored for it, says nothing about the new one.
    const renamed = run("Card B", asked.scan, { intent: "scan" });
    expect(() => run("Card B", renamed.scan, answer)).toThrow("generation-conflict");
    expect(() => run("Card B", renamed.scan, { ...answer, proof: renamed.scan.proof })).toThrow("generation-conflict");
    expect(() => run("Card B", asked.scan, { ...answer, choices: [], confirmUnknown: true })).toThrow(
      "generation-conflict",
    );
    expect(run("Card B", answered.scan, { intent: "scan" }).screen.rows).toMatchObject([{ status: "unknown" }]);
  });

  it("reserves a unique match without a publication identity until the seller accepts an exact preview", () => {
    const first = match([offer], [item]);
    expect(first.approved).toEqual([]);
    expect(first.scan.assigned).toMatchObject([
      { managed: false, inventoryItemId: "item", externalListingId: "123", externalOfferId: "900" },
    ]);
    expect(first.screen).toMatchObject({ linked: 1, pending: 1, priceChanges: 1, quantityChanges: 0 });
    expect(match([offer], [{ ...item, publishQuantity: 0, priceUsd: "15.0" }]).screen).toMatchObject({
      priceChanges: 0,
      quantityChanges: 1,
    });
    expect(() => manage(first.scan, [offer], [{ ...item, priceUsd: "9.00" }])).toThrow("generation-conflict");
    const confirmed = manage(first.scan);
    expect(confirmed.approved).toHaveLength(1);
    const data = confirmed.approved[0]!;
    const event = channelListingEventCodec.decode(
      channelListingEventCodec.encode({ type: "channels.channel-listing.existing-managed", data }),
    );
    const state = evolveChannelListing(initialChannelListingAggregateState, event);
    expect(state).toMatchObject({
      externalListingId: "123",
      externalOfferId: "900",
      lastPushedQuantity: null,
      lastDesiredIntent: null,
    });
    const input = listingInput();
    expect(
      composeChannelListingPublication({
        ...input,
        connection: { ...input.connection, providerKey: "ebay", publicationScopeState: { kind: "current" } },
        link: { kind: "existing", state },
      }),
    ).toMatchObject({ kind: "publishable", intent: "update" });
    expect(scan([offer], [item], confirmed.scan).approved).toEqual([]);
    const disappeared = scan([], [item], confirmed.scan);
    expect(disappeared.scan).toMatchObject({ assigned: [], heldItems: [] });
    expect(disappeared.ended).toHaveLength(1);
    expect(evolveChannelListing(state, { type: "channels.channel-listing.existing-ended", data })).toMatchObject({
      externalListingId: null,
      externalOfferId: null,
    });
  });
  it("keeps a managed offer current after another sale changes stock from two to one", () => {
    const pair = [{ ...offer, quantity: 2 }],
      stock = [{ ...item, quantity: 2 }];
    const approved = manage(match(pair, stock).scan, pair, stock);
    const next = scan(pair, [item], approved.scan);
    expect(next.screen).toMatchObject({ linked: 1, pending: 0, held: false, rows: [{ status: "managed" }] });
    expect(next.scan.assigned).toEqual(approved.scan.assigned);
  });
  it("keeps a managed listing that sold out until its stock returns, but never matches a new one", () => {
    const approved = manage(match([offer], [item]).scan);
    const empty: EbayOffer = { ...offer, quantity: 0, supported: false, sold: 1, soldOut: true };
    const soldOut = scan([empty], [{ ...item, quantity: 0 }], approved.scan);
    expect(soldOut.ended).toEqual([]);
    expect(soldOut.scan.assigned).toEqual(approved.scan.assigned);
    expect(scan([{ ...offer, sold: 1 }], [item], soldOut.scan).scan.assigned).toEqual(approved.scan.assigned);
    // The same listing with something else wrong is no longer one Chase Sets can keep current.
    expect(scan([{ ...empty, soldOut: false }], [item], approved.scan).screen.rows[0]?.status).not.toBe("managed");
    expect(scan([empty], [item]).screen).toMatchObject({ linked: 0, pending: 0 });
  });
  it("does not ask the seller again because something sold", () => {
    const first = match([{ ...offer, sold: 3 }], [item]);
    expect(first.screen.proof).toBe(match([offer], [item]).screen.proof);
    expect(scan([{ ...offer, sold: 4 }], [item], first.scan).screen.proof).toBe(first.screen.proof);
  });
  it("refuses an older tab's approval even when a second tab already scanned the new price", () => {
    const first = match([offer], [item]);
    const changed = [{ ...offer, priceUsd: "19.00" }];
    const latest = scan(changed, [item], first.scan);
    expect(() =>
      matchEbayListings(
        scope,
        changed,
        [item],
        latest.scan,
        {
          intent: "manage",
          choices: [],
          proof: first.screen.proof,
        },
        complete,
      ),
    ).toThrow("generation-conflict");
  });
  it("retains the original physical choice across reconnect but never carries over management", () => {
    const first = match([offer], [item, second]);
    const linked = match([offer], [item, second], [first.screen.rows[0]!.choices[1]!.key]);
    const managed = manage(linked.scan, [offer], [item, second]);
    const reconnected = scan([offer], [item, second], managed.scan, { ...scope, connectionId: "new" });
    expect(reconnected.scan.assigned).toMatchObject([
      { connectionId: "new", inventoryItemId: "item-2", managed: false },
    ]);
    expect(reconnected.screen).toMatchObject({ linked: 1, pending: 1, needsReview: 0 });
    expect(reconnected.approved).toEqual([]);
    expect(
      scan([offer], [item, second], managed.scan, { ...scope, bindingId: "someone else" }).screen.needsReview,
    ).toBe(1);
  });
  it("honors Leave unmatched on rescan and requests the seller's bulk decision for unknown SKUs", async () => {
    const untouched = match([offer], [item, second], []);
    expect(untouched.scan.heldItems).toEqual(["item", "item-2"]);
    const left = match([offer], [item, second], [untouched.screen.rows[0]!.leaveKey!]);
    expect(left.scan).toMatchObject({ assigned: [], heldItems: [], heldProducts: [] });
    expect(scan([offer], [item, second], left.scan).screen.needsReview).toBe(0);
    const reconnect = { ...scope, connectionId: "new", setupGeneration: 1 };
    expect(scan([offer], [item, second], left.scan, reconnect).screen.needsReview).toBe(0);
    const unknown = { ...offer, product: null };
    const check = match([unknown], [item]);
    expect(check.scan.unidentified).toBe(true);
    expect(
      matchEbayListings(
        scope,
        [unknown],
        [item],
        check.scan,
        {
          intent: "review",
          proof: check.scan.proof,
          choices: [],
          confirmUnknown: false,
        },
        complete,
      ).scan.unidentified,
    ).toBe(true);
    const resolved = match([unknown], [item], []);
    expect(resolved.scan.unidentified).toBe(false);
    expect(scan([unknown], [item], resolved.scan).scan.unidentified).toBe(false);
    expect(scan([unknown], [item], resolved.scan, reconnect).scan.unidentified).toBe(false);
    expect(scan([unknown], [item], resolved.scan, { ...reconnect, bindingId: "other" }).scan.unidentified).toBe(true);
    const [sku] = await discover({ ...items, inventoryItems: [{ ...inventory, product: {} }] }, offers);
    expect(match([sku!], [{ ...item, itemId: inventory.sku }]).screen.linked).toBe(1);
  });

  it("shows a read-only preview, and makes no guess when a printing, condition, location, certificate or count differs", () => {
    for (const mismatch of [
      { product: "568" },
      { condition: "NEW" },
      { location: "other" },
      { quantity: 2 },
      { graded: true },
      { certificate: "1234" },
    ]) {
      expect(match([offer], [{ ...item, ...mismatch }])).toMatchObject({
        approved: [],
        screen: { untouched: 1, rows: [{ status: "unmatched" }] },
      });
    }
    expect(match([{ ...offer, supported: false }], [item]).screen.rows[0]?.status).toBe("unsupported");
    expect(scan([offer], [item], null, { ...scope, writable: false })).toMatchObject({
      approved: [],
      screen: { needsAccess: true, untouched: 1 },
    });
    expect(match([offer], []).screen.rows[0]?.status).toBe("unmatched");
  });

  it("recognizes a slab by its certificate when nothing else identifies it, and checks the rest", () => {
    const listed: EbayOffer = { ...offer, product: null, certificate: "1234", condition: "slab" };
    const slab: Stock = { ...item, product: null, certificate: "1234", condition: "slab", graded: true };
    expect(match([listed], [slab]).screen).toMatchObject({ linked: 1, pending: 1, unknown: 0 });
    // eBay names the printing, which the Catalog may not know or may know as another one.
    expect(match([{ ...listed, product: "567" }], [slab]).screen.linked).toBe(1);
    expect(match([{ ...listed, product: "567" }], [{ ...slab, product: "998" }]).screen.linked).toBe(1);
    // Among copies of one printing, only the slab eBay names is held or linked.
    const copy = { ...second, certificate: "5678", condition: "slab", graded: true };
    const pair = match([{ ...listed, product: "567" }], [{ ...slab, product: "567" }, copy]);
    expect(pair.scan.assigned).toMatchObject([{ inventoryItemId: "item" }]);
    expect(pair.scan.heldItems).toEqual([]);
    // Stock answering to two ePIDs is still one copy.
    const twice = [
      { ...slab, product: "567" },
      { ...slab, product: "998" },
    ];
    expect(match([{ ...listed, product: "567" }], twice).screen).toMatchObject({ linked: 1, needsReview: 0 });
    // Another grader or grade can share a number: hold the slab, link nothing.
    const mismatch = match([{ ...listed, condition: "another grade" }], [slab]);
    expect(mismatch.screen).toMatchObject({ linked: 0, rows: [{ status: "unmatched" }] });
    expect(mismatch.scan).toMatchObject({ assigned: [], heldItems: ["item"], unidentified: false });
    const placeholder = match([{ ...listed, certificate: "N/A" }], [{ ...slab, certificate: "N/A" }]);
    expect(placeholder.screen).toMatchObject({ linked: 0, unknown: 1 });
  });

  it("holds stock whose condition eBay has no equivalent for, and never matches it", () => {
    for (const condition of ["LIKE_NEW", null]) {
      const held = match([{ ...offer, condition }], [{ ...item, condition: null }]);
      expect(held.screen).toMatchObject({ linked: 0, rows: [{ status: "unmatched" }] });
      expect(held.scan.heldItems).toEqual(["item"]);
    }
  });

  it("keeps variations distinct and asks once for competing inventory, in either direction", () => {
    const two = match([offer, { ...other, product: "998" }], [item, { ...second, product: "998" }]);
    expect(two.screen.linked).toBe(2);
    expect(two.scan.assigned.map((link) => link.externalOfferId)).toEqual(["900", "901"]);
    const review = match([offer, other], [item, second]);
    expect(review.screen.needsReview).toBe(2);
    expect(review.scan.assigned).toHaveLength(0);
    const keys = review.screen.rows.map((row, i) => row.choices[i]!.key);
    const saved = match([offer, other], [item, second], keys);
    expect(saved.screen.linked).toBe(2);
    expect(scan([offer, other], [item, second], saved.scan).approved).toEqual([]);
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
      needsReview: 1,
    });
    const partial = match([offer, other], [item, second], [keys[0]!]);
    expect(partial.screen.needsReview).toBe(1);
    expect(partial.scan.heldItems).toContain("item-2");
    expect(partial.scan.dismissed).toEqual([]);
  });

  it("refuses replay under another binding, grant, setup, revision or offer and rejects hand-written authorities", () => {
    const key = match([offer], [item, second]).screen.rows[0]!.choices[0]!.key;
    for (const changed of [
      { bindingId: "other" },
      { connectionId: "other" },
      { generation: 2 },
      { setupGeneration: 3 },
    ]) {
      const initial = match([offer], [item, second]);
      expect(() =>
        matchEbayListings(
          { ...scope, ...changed },
          [offer],
          [item, second],
          initial.scan,
          {
            intent: "review",
            proof: initial.scan.proof,
            choices: [key],
          },
          complete,
        ),
      ).toThrow("generation-conflict");
    }
    expect(() => match([offer], [{ ...item, revision: "3" }, second], [key])).toThrow("generation-conflict");
    expect(() => match([other], [item, second], [key])).toThrow("generation-conflict");
    for (const body of [null, [], { choices: [key, key] }, { choices: ["listing"] }, { choices: [], offerId: "123" }])
      expect(() => parseMatchCommand(body)).toThrow("invalid-selection");
    expect(parseMatchCommand({ intent: "review", proof: key, choices: [key] })).toMatchObject({ choices: [key] });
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
        approved: [],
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
      assigned: [{ inventoryItemId: "item-2", listingId: "listing-2", managed: false }],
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
    grant("fake"),
    AbortSignal.timeout(2000),
  );
const items = { total: 1, inventoryItems: [inventory] },
  offers = { total: 1, offers: [published] };

describe("slabs of a grading company eBay only calls Other", () => {
  const { ags, fcg } = catalogSeedIds.dimensions.gradingCompany.optionIds;
  const stocked = (unnamedGrader: string): Stock => ({ ...item, graded: true, certificate: "777", unnamedGrader });
  const offered = (title: string | null): EbayOffer => ({ ...offer, title, certificate: "777" });

  it.each([
    ["Dragonite AGS 9", ags, 1],
    ["Dragonite FCG 9", ags, 0],
    ["Dragonite FCG 9", fcg, 1],
    ["Dragonite 9", ags, 0],
    ["Dragonite AGS FCG 9", ags, 0],
    [null, ags, 0],
  ])("links the listing %s only to the company its title names", (title, company, linked) => {
    const found = match([offered(title)], [stocked(company)]);
    expect(found.screen.linked).toBe(linked);
    // A slab that could still be this one is not listed again.
    expect(found.scan.heldItems).toEqual(linked ? [] : ["item"]);
  });

  it("reads the title from the search when the Inventory API leaves it out", () => {
    const census = (title: string): LegacyCensus => ({
      status: "complete",
      listings: [
        {
          listingId: "123",
          title,
          format: "FIXED_PRICE",
          marketplace: "EBAY_US",
          onHold: false,
          lotSize: null,
          items: [],
        },
      ],
    });
    const linked = (title: string) =>
      matchEbayListings(scope, [offered(null)], [stocked(ags)], null, { intent: "scan" }, census(title)).screen.linked;
    expect([linked("Dragonite AGS 9"), linked("Dragonite FCG 9")]).toEqual([1, 0]);

    // Left unmatched once, it is looked at again when the seller corrects the title.
    const run = (title: string, previous: Scan | null, command: Parameters<typeof matchEbayListings>[4]) =>
      matchEbayListings(scope, [offered(null)], [stocked(ags)], previous, command, census(title));
    const first = run("Dragonite 9", null, { intent: "scan" });
    const left = run("Dragonite 9", first.scan, {
      intent: "review",
      proof: first.screen.proof,
      choices: [first.screen.rows[0]!.leaveKey!],
    });
    expect(left.scan.dismissed).toHaveLength(1);
    expect(run("Dragonite 9", left.scan, { intent: "scan" }).scan.dismissed).toHaveLength(1);
    expect(run("Dragonite AGS 9", left.scan, { intent: "scan" })).toMatchObject({
      screen: { linked: 1 },
      scan: { dismissed: [] },
    });
  });
});

describe("Sandbox inventory and offer observations", () => {
  it("reads how many units sold, and tells a listing without stock from one with a problem", async () => {
    const read = async (listing: object, changes: object = {}) =>
      (
        await discover(items, {
          total: 1,
          offers: [{ ...published, ...changes, listing: { ...published.listing, ...listing } }],
        })
      )[0];
    expect(await read({ soldQuantity: 4 })).toMatchObject({ sold: 4, soldOut: false, supported: true });
    expect(await read({})).toMatchObject({ sold: null });
    expect(await read({ soldQuantity: "4" })).toMatchObject({ sold: null });
    for (const listingStatus of ["ACTIVE", "OUT_OF_STOCK"])
      expect(await read({ listingStatus }, { availableQuantity: 0 })).toMatchObject({
        soldOut: true,
        supported: false,
      });
    for (const [listing, changes] of [
      [{ listingStatus: "ENDED" }, {}],
      [{ listingOnHold: true }, {}],
      [{}, { format: "AUCTION" }],
      [{}, { marketplaceId: "EBAY_GB" }],
      [{}, { status: "UNPUBLISHED" }],
    ])
      expect(await read(listing!, { availableQuantity: 0, ...changes })).toMatchObject({
        soldOut: false,
        supported: false,
      });
  });
  it("says which listings are over, without undoing what the seller reviewed", async () => {
    const read = async (listing: object, changes: object = {}) =>
      (
        await discover(items, {
          total: 1,
          offers: [{ ...published, ...changes, listing: { ...published.listing, ...listing } }],
        })
      )[0]!;
    for (const over of [
      await read({ listingStatus: "ENDED" }),
      await read({ listingStatus: "EBAY_ENDED" }),
      await read({}, { status: "UNPUBLISHED" }),
    ]) {
      expect(over.ended).toBe(true);
      const { ended: _, ...unsaid } = over;
      expect(scan([over], []).screen.rows).toMatchObject([{ ended: true }]);
      expect(scan([over], []).scan).toEqual(scan([unsaid], []).scan);
    }
    for (const up of [await read({}), await read({ listingOnHold: true }), await read({ listingStatus: "ANOTHER" })]) {
      expect(up).not.toHaveProperty("ended");
      expect(scan([up], []).screen.rows[0]).not.toHaveProperty("ended");
    }
  });
  it("rejects a changing total or a short, empty or overlapping page even with a next link", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ sku: String(i) }));
    for (const [first, last] of [
      [full, { total: 102, inventoryItems: [{ sku: "100" }, { sku: "101" }] }],
      [full, { total: 101, inventoryItems: [{ sku: "99" }] }],
      [full.slice(1), { total: 101, inventoryItems: [{ sku: "100" }, { sku: "101" }] }],
      [[], { total: 101, inventoryItems: [] }],
    ] as const) {
      const read = vi.fn(async (url: string) => {
        if (url.includes("offer?")) return { total: 0 };
        return url.endsWith("offset=0") ? { total: 101, next: "more", inventoryItems: first } : last;
      });
      await expect(discoverEbayOffers(read, grant("fake"), AbortSignal.timeout(1500))).rejects.toThrow("incomplete");
      expect(read).toHaveBeenCalledTimes(first.length === 100 ? 2 : 1);
    }
  });
  it("resumes a complete batch after timeout, rejects a repeated offer and restarts a shifted inventory at zero", async () => {
    const inventoryItems = Array.from({ length: 5 }, (_, i) => ({ ...inventory, sku: String(i) }));
    const checkpoints: Checkpoint[] = [];
    const progress = {
      save: async (value: Checkpoint) => {
        checkpoints.push(value);
      },
      skus: {},
      previousSkus: {},
      prior: [],
    };
    const controller = new AbortController();
    let duplicate = false;
    const read = vi.fn(async (url: string) => {
      const sku = new URL(url).searchParams.get("sku");
      if (!sku) return { total: 5, inventoryItems };
      if (sku === "4" && !controller.signal.aborted) {
        controller.abort(new Error("timeout"));
        controller.signal.throwIfAborted();
      }
      return { total: 1, offers: [{ ...published, sku, offerId: duplicate ? "1" : sku }] };
    });
    await expect(discoverEbayOffers(read, grant("fake"), controller.signal, progress)).rejects.toThrow("timeout");
    expect(checkpoints.map((c) => [c.checked, c.total])).toEqual([
      [0, 5],
      [4, 5],
    ]);
    const retry = { ...progress, resume: JSON.parse(JSON.stringify(checkpoints[1])) as Checkpoint };
    read.mockClear();
    const result = await discoverEbayOffers(read, grant("fake"), AbortSignal.timeout(2000), retry);
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.map((o) => o.offerId)).toEqual(["0", "1", "2", "3", "4"]);
    expect(checkpoints.at(-1)?.checked).toBe(5);
    duplicate = true;
    // A changed offer identity is malformed provider data, not a duplicate.
    await expect(discoverEbayOffers(read, grant("fake"), AbortSignal.timeout(2000), retry)).rejects.toThrow(
      "incomplete",
    );
    duplicate = false;
    inventoryItems.reverse();
    checkpoints.length = 0;
    read.mockClear();
    await expect(discoverEbayOffers(read, grant("fake"), AbortSignal.timeout(2000), retry)).resolves.toEqual(result);
    expect(read).toHaveBeenCalledTimes(6);
    expect(checkpoints.map((c) => c.checked)).toEqual([0, 4, 5]);
    expect(checkpoints[0]!.offers).toEqual([]);
  });

  it("accepts a 2,500-SKU resumable census while keeping the per-pass page bound", async () => {
    const inventoryItems = Array.from({ length: 2500 }, (_, i) => ({ ...inventory, sku: `sku-${i}` }));
    const read = vi.fn(async (url: string) => {
      if (url.includes("inventory_item")) {
        const offset = Number(new URL(url).searchParams.get("offset"));
        return {
          total: inventoryItems.length,
          next: offset + 100 < inventoryItems.length ? "more" : undefined,
          inventoryItems: inventoryItems.slice(offset, offset + 100),
        };
      }
      return { total: 0, offers: [] };
    });
    const result = await discoverEbayOffers(read, grant("fake"), AbortSignal.timeout(15_000));
    expect(result).toEqual([]);
    expect(read.mock.calls.filter(([url]) => url.includes("inventory_item")).length).toBe(25);
    expect(read.mock.calls.every(([url]) => !url.includes("inventory_item") || url.includes("limit=100"))).toBe(true);
  });

  it("collapses an offer repeated on a later provider page", async () => {
    const firstPage = Array.from({ length: 100 }, (_, i) => ({
      ...published,
      offerId: `offer-${i}`,
      listing: { listingId: `listing-${i}`, listingStatus: "ACTIVE" },
    }));
    const read = vi.fn(async (url: string) => {
      if (url.includes("inventory_item")) return { total: 1, inventoryItems: [inventory] };
      const offset = Number(new URL(url).searchParams.get("offset"));
      return offset === 0 ? { total: 101, next: "more", offers: firstPage } : { total: 101, offers: [firstPage[0]] };
    });
    const result = await discoverEbayOffers(read, grant("fake"), AbortSignal.timeout(2000));
    expect(result).toHaveLength(100);
    expect(new Set(result.map((offer) => offer.offerId)).size).toBe(100);
  });

  it("rejects one listing reported under two offer IDs instead of dropping either", async () => {
    const read = vi.fn(async (url: string) => {
      if (url.includes("inventory_item")) return { total: 1, inventoryItems: [inventory] };
      return {
        total: 2,
        offers: [
          { ...published, offerId: "offer-a", listing: { listingId: "listing-1", listingStatus: "ACTIVE" } },
          { ...published, offerId: "offer-b", listing: { listingId: "listing-1", listingStatus: "ACTIVE" } },
        ],
      };
    });
    await expect(discoverEbayOffers(read, grant("fake"), AbortSignal.timeout(2000))).rejects.toThrow("incomplete");
  });

  it("keeps repeated certificates visible so matching flags duplicate physical slabs", async () => {
    const graded = {
      ...inventory,
      conditionDescriptors: [
        { name: "27501", values: ["PSA"] },
        { name: "27502", values: ["10"] },
        { name: "27503", additionalInfo: "#001234" },
      ],
    };
    const read = vi.fn(async (url: string) => {
      if (url.includes("inventory_item"))
        return {
          total: 2,
          inventoryItems: [
            { ...graded, sku: "graded-a" },
            { ...graded, sku: "graded-b" },
          ],
        };
      const sku = new URL(url).searchParams.get("sku");
      return {
        total: 1,
        offers: [
          {
            ...published,
            sku,
            offerId: `offer-${sku}`,
            listing: { listingId: `listing-${sku}`, listingStatus: "ACTIVE" },
          },
        ],
      };
    });
    const result = await discoverEbayOffers(read, grant("fake"), AbortSignal.timeout(2000));
    expect(result).toHaveLength(2);
    expect(matchEbayListings(scope, result, [], null, { intent: "scan" }, complete).screen.rows).toEqual([
      expect.objectContaining({ status: "duplicate" }),
      expect.objectContaining({ status: "duplicate" }),
    ]);
  });
  it("only accepts a missing link after a complete second lookup against its own SKU", async () => {
    const [seen] = await discover(items, offers);
    const prior = scan([seen!], [item]).scan.assigned;
    expect(prior).toHaveLength(1);
    const options = { save: async () => {}, prior, skus: {}, previousSkus: { [seen!.variation]: inventory.sku } };
    const read = vi.fn(async (url: string) => (url.includes("inventory_item") ? { total: 0 } : (offers as unknown)));
    const check = (previousSkus = options.previousSkus) =>
      discoverEbayOffers(read, grant("fake"), AbortSignal.timeout(2000), { ...options, previousSkus });
    await expect(check()).rejects.toThrow("incomplete");
    expect(read.mock.calls.at(-1)?.[0]).toContain("/offer?sku=a+%2F%2B%23&limit=100&offset=0");
    await expect(check({})).resolves.toEqual([]);
    read.mockResolvedValueOnce({ total: 2, inventoryItems: [inventory] });
    await expect(check({})).rejects.toThrow("incomplete");
    const backfill: Record<string, string> = {};
    read.mockResolvedValueOnce(items).mockResolvedValueOnce(offers);
    await discoverEbayOffers(read, grant("fake"), AbortSignal.timeout(2000), {
      ...options,
      previousSkus: {},
      skus: backfill,
    });
    expect(backfill).toEqual({ [seen!.variation]: inventory.sku });
    await expect(check({ [seen!.variation]: "another" })).rejects.toThrow("incomplete");
    for (const response of [
      { total: 1, offers: [] },
      { total: 1, offers: [{ sku: "foreign", status: "UNPUBLISHED" }] },
      { total: 0, offers: null },
      {},
    ]) {
      read.mockResolvedValueOnce({ total: 0 }).mockResolvedValueOnce(response);
      await expect(check()).rejects.toThrow("incomplete");
    }
    read.mockResolvedValueOnce({ total: 0 }).mockRejectedValueOnce(new Error("timeout"));
    await expect(check()).rejects.toThrow("timeout");
    read.mockResolvedValue({ total: 0 });
    await expect(check()).resolves.toEqual([]);
  });
  it("uses fixed-origin read addresses, encodes seller SKUs, and never returns a token or raw SKU", async () => {
    const read = vi.fn(async (url: string) => (url.includes("inventory_item") ? items : offers));
    const result = await discoverEbayOffers(read, grant("synthetic-token"), AbortSignal.timeout(1000));
    expect(read.mock.calls.map((call) => call[0])).toEqual([
      "https://api.sandbox.ebay.com/sell/inventory/v1/inventory_item?limit=100&offset=0",
      "https://api.sandbox.ebay.com/sell/inventory/v1/offer?sku=a+%2F%2B%23&limit=100&offset=0",
    ]);
    expect(result).toEqual([
      {
        ...offer,
        variation: expect.stringMatching(/^[a-f0-9]{64}$/u),
        sold: null,
        soldOut: false,
        // The item says "LIKE_NEW" and gives no grader, grade or certificate.
        undescribed: true,
      },
    ]);
    expect(JSON.stringify(result)).not.toContain(inventory.sku);
    expect(JSON.stringify(result)).not.toContain("synthetic-token");
  });
  it("pages beyond 100 seller SKUs with fixed-origin offsets, without following next URLs", async () => {
    const read = vi.fn(async (url: string) => {
      if (url.includes("inventory_item")) {
        const offset = Number(new URL(url).searchParams.get("offset"));
        return {
          offset,
          total: 101,
          next: offset ? undefined : "https://invalid.example/",
          inventoryItems: Array.from({ length: offset ? 1 : 100 }, (_, index) => ({ sku: String(offset + index) })),
        };
      }
      return { total: 0 };
    });
    expect(await discoverEbayOffers(read, grant("fake"), AbortSignal.timeout(3000))).toEqual([]);
    expect(read).toHaveBeenCalledTimes(103);
    expect(read.mock.calls[1]![0]).toMatch(/inventory_item\?limit=100&offset=100$/);
    expect(read.mock.calls.every(([url]) => url.startsWith("https://api.sandbox.ebay.com/"))).toBe(true);
  });
  it("reads page numbers and either meaning of a page's size, as eBay documents and as it answers", async () => {
    const all = Array.from({ length: 101 }, (_, i) => ({ sku: String(i) }));
    for (const size of [(rows: number) => rows, () => 2]) {
      const read = vi.fn(async (url: string) => {
        if (url.includes("offer?")) return { total: 0 };
        const page = Number(new URL(url).searchParams.get("offset"));
        const inventoryItems = all.slice(page * 100, page * 100 + 100);
        return {
          href: `/sell/inventory/v1/inventory_item?limit=100&offset=${page}`,
          limit: 100,
          size: size(inventoryItems.length),
          total: 101,
          ...(page ? {} : { next: "/sell/inventory/v1/inventory_item?limit=100&offset=1" }),
          inventoryItems,
        };
      });
      expect(await discoverEbayOffers(read, grant("fake"), AbortSignal.timeout(3000))).toEqual([]);
      expect(read.mock.calls[1]![0]).toMatch(/inventory_item\?limit=100&offset=1$/u);
      expect(read).toHaveBeenCalledTimes(103);
    }
    await expect(discover({ ...items, size: 2 }, offers)).rejects.toThrow("incomplete");
  });
  it("shows a listing whose condition eBay left partly out, holds its stock and never links it", async () => {
    const stated = (...descriptors: object[]) => ({
      ...items,
      inventoryItems: [
        {
          ...inventory,
          conditionDescriptors: [
            { name: "27501", values: ["275010"] },
            { name: "27502", values: ["275020"] },
            ...descriptors,
          ],
        },
      ],
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      for (const [answer, part] of [
        [stated({ name: "27503" }), "27503"],
        [stated({ name: "27503", additionalInfo: "" }), "27503"],
        [stated({ name: "27503", values: ["SECRET-1"] }), "27503"],
        [stated({ name: "40009", values: [] }), "40009"],
        [stated({ name: "40009", values: ["1", "2"] }), "40009"],
      ] as const) {
        warn.mockClear();
        const [seen] = await discover(answer, offers);
        expect(seen).toMatchObject({ listingId: "123", certificate: null, supported: false });
        const copy = { ...item, graded: true, certificate: "777", condition: seen!.condition };
        expect(scan([seen!], [copy])).toMatchObject({ scan: { heldItems: ["item"], assigned: [] } });
        expect(warn.mock.calls).toEqual([
          ["[channels] a condition on eBay could not be read", expect.objectContaining({ items: 1, part })],
        ]);
        expect(JSON.stringify(warn.mock.calls)).not.toContain("SECRET");
      }
    } finally {
      warn.mockRestore();
    }
  });
  it("takes eBay's word that a SKU has no offer, except for one that is linked", async () => {
    const refused = (status: number, ...errorIds: number[]) =>
      new EbayAnswerRefused("provider-unavailable", status, errorIds);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const run = (error: Error, prior: Scan["assigned"] = []) =>
        discoverEbayOffers(
          async (url) => {
            if (url.includes("inventory_item")) return items;
            throw error;
          },
          grant("fake"),
          AbortSignal.timeout(2000),
          { save: async () => {}, prior, skus: {}, previousSkus: {} },
        );
      expect(await run(refused(404, 25713))).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
      const [seen] = await discover(items, offers);
      const { assigned } = scan([seen!], [item]).scan;
      for (const [error, prior, says] of [
        [refused(404, 25713), assigned, { status: 404, errorIds: "25713" }],
        [refused(404), [], { status: 404, errorIds: "" }],
        [refused(500, 25001), [], { status: 500, errorIds: "25001" }],
        [new TypeError("fetch failed"), [], { reason: "TypeError" }],
      ] as const) {
        warn.mockClear();
        await expect(run(error, [...prior])).rejects.toBe(error);
        expect(warn.mock.calls).toEqual([
          [
            "[channels] a seller's eBay offers could not be read",
            expect.objectContaining({ part: "offers", received: 0, ...says }),
          ],
        ]);
      }
    } finally {
      warn.mockRestore();
    }
  });
  it("accepts numbers for eBay's identifiers and a lot size that says there is no lot", async () => {
    for (const lotSize of [undefined, null, 0, 1])
      expect(
        await discover(items, {
          total: 1,
          offers: [{ ...published, offerId: 900, listing: { ...published.listing, listingId: 123 }, lotSize }],
        }),
      ).toMatchObject([{ offerId: "900", listingId: "123", supported: true }]);
  });
  it("names the part of an answer that stopped it, never a value", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const changed = (change: object) => ({ total: 1, offers: [{ ...published, ...change }] });
      for (const [answer, part, found] of [
        [{ offers: [published] }, "offers.total", "undefined"],
        [{ total: 1, offers: [] }, "offers.next", "0 of 1, without another page"],
        [{ total: 1, offers: null }, "offers", "total number, offers null"],
        [{ ...offers, size: 0 }, "offers.size", "number, not 1"],
        [changed({ sku: "SECRET" }), "offers.sku", "string, not the one asked for"],
        [changed({ listing: undefined, "SECRET SKU": 1 }), "offers.listing", expect.stringContaining("offerId string")],
        [changed({ listing: { listingStatus: "ACTIVE" } }), "offers.listing.listingId", "listingStatus string"],
      ] as const) {
        warn.mockClear();
        await expect(discover(items, answer)).rejects.toThrow("incomplete");
        expect(warn.mock.calls).toEqual([["[channels] a seller's eBay offers could not be read", { part, found }]]);
        expect(JSON.stringify(warn.mock.calls)).not.toContain("SECRET");
      }
    } finally {
      warn.mockRestore();
    }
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
