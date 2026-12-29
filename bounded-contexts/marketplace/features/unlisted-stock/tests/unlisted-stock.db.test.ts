import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { module as marketplaceModule } from "../../../index";
import { createMarketplaceListingRuntime } from "../../listings/api/runtime";
import { buildMarketplaceListingProjectionHandlers } from "../../listings/read-model/projection";
import { createUnlistedStockRuntime, type OpeningPrices } from "../api/runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;
const seller = "acc_seller";
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_seller" as never, forAccountId: seller as never },
};
const address = {
  name: "Seller",
  line1: "1 Main St",
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
};
const measure = {
  catalogItemId: "cat_test",
  productId: "cat_test::",
  selectedOptions: [],
  measureVersion: "pm_test",
  unitLengthInches: 3.5,
  unitWidthInches: 2.5,
  unitHeightInches: 0.01,
  unitWeightOunces: 0.1,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-thickness",
  source: "profile",
  confidence: "measured",
};

describeDb("reviewing and listing everything in stock", () => {
  let pools: Readonly<Record<"marketplace", PgTransactionalPool>>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["marketplace"], "marketplace_unlisted_stock");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.marketplace.query(marketplaceModule.schemaSql);
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  it("puts a whole stock on sale from one confirmation and never lists an item twice", async () => {
    // One more than a page of prices, with more of them priced than one page of Listings holds.
    const f = await fixture(pools.marketplace, 501, 45);
    await f.stock("inv_a_blocked", "cat_unmeasured", 1);
    await f.stock("inv_a_held", "cat_test", 2);
    await f.hold("inv_a_held", 2);
    await f.stock("inv_a_partly_held", "cat_test", 5);
    await f.hold("inv_a_partly_held", 2);
    await f.stock("inv_a_draft", "cat_test", 1);
    await f.draft("inv_a_draft");
    await f.stock("inv_a_other_seller", "cat_test", 1, "acc_other");

    // Everything but the held item, the draft and the other seller's: 501, the blocked one and the partly held one.
    expect(await f.review.read(seller)).toEqual({ unlisted: { items: 503, units: 505 }, review: null });
    expect((await f.review.start(seller)).review).toMatchObject({ status: "pricing", revision: 1 });
    await f.settle();

    const ready = (await f.review.read(seller)).review!;
    expect(ready).toMatchObject({
      status: "ready",
      pricesExpired: false,
      views: {
        ready: { items: 46, units: 48 },
        "needs-price": { items: 456, units: 456 },
        "cannot-list": { items: 1, units: 1 },
      },
      askingTotals: [{ amount: "239.52", currencyCode: "USD" }],
    });
    expect(await f.items("cannot-list")).toMatchObject([
      { inventoryItemId: "inv_a_blocked", reason: "shipping-measure-missing" },
    ]);
    expect((await f.items("needs-price"))[0]).toMatchObject({ reason: "no-market-price", priceAmount: null });

    // One item that is not in the review refuses every price sent with it, and the review stays as it was.
    await expect(
      f.review.setPrices({
        accountId: seller,
        revision: ready.revision,
        prices: [
          { inventoryItemId: "inv_0500", priceAmount: "99.00" },
          { inventoryItemId: "inv_a_other_seller", priceAmount: "99.00" },
        ],
      }),
    ).rejects.toMatchObject({ code: "invalid-request" });
    expect((await f.review.read(seller)).review).toEqual(ready);

    // The seller prices one item Pricing could not, and leaves one out.
    const priced = (
      await f.review.setPrices({
        accountId: seller,
        revision: ready.revision,
        prices: [
          { inventoryItemId: "inv_0500", priceAmount: "12.5" },
          { inventoryItemId: "inv_0000", priceAmount: null },
        ],
      })
    ).review!;
    expect(priced.views.ready.items).toBe(46);
    expect(priced.views["left-out"].items).toBe(1);
    await expect(f.review.confirm({ accountId: seller, revision: ready.revision }, context)).rejects.toMatchObject({
      code: "review-changed",
    });

    const confirmation = { accountId: seller, revision: priced.revision };
    expect((await f.review.confirm(confirmation, context)).review?.status).toBe("listing");
    expect((await f.review.confirm(confirmation, context)).review?.status).toBe("listing");
    await f.settle();
    // A worker that stopped before it could record its page lists the same items again under the same identities.
    await pools.marketplace.query(
      `UPDATE marketplace_unlisted_stock_review_items SET outcome = NULL, listing_id = NULL WHERE outcome = 'listed'`,
    );
    await pools.marketplace.query("UPDATE marketplace_unlisted_stock_reviews SET status = 'listing'");
    await f.settle();

    expect((await f.review.read(seller)).review).toMatchObject({
      status: "completed",
      views: { ready: { items: 0 }, listed: { items: 46 }, "not-listed": { items: 0 } },
    });
    const listings = await f.listings();
    expect(listings).toHaveLength(47);
    expect(new Set(listings.map((row) => row.inventory_item_id)).size).toBe(47);
    const listing = (id: string) => listings.find((row) => row.inventory_item_id === id);
    expect(listing("inv_0500")).toMatchObject({ status: "active", price_amount: "12.50", quantity_cap: 1 });
    expect(listing("inv_a_partly_held")).toMatchObject({ quantity_cap: 3, follows_stock: true });
    expect(listing("inv_a_draft")?.status).toBe("draft");
    expect(listing("inv_0000")).toBeUndefined();
    const listed = await f.items("listed");
    expect(listed.every((item) => item.listingId?.startsWith("lst_"))).toBe(true);

    // Repeating the confirmation later is still no second sale.
    expect((await f.review.confirm(confirmation, context)).review?.status).toBe("completed");
    expect(await f.review.run()).toBe(0);

    // A new review covers what is left, and keeps the seller's own answer.
    await f.review.start(seller);
    await f.settle();
    const next = await f.review.read(seller);
    expect(next.unlisted).toEqual({ items: 457, units: 457 });
    expect(next.review).toMatchObject({
      status: "ready",
      views: { ready: { items: 0 }, "left-out": { items: 1 }, "needs-price": { items: 455 }, listed: { items: 0 } },
    });
    await expect(
      f.review.confirm({ accountId: seller, revision: next.review!.revision }, context),
    ).rejects.toMatchObject({ code: "nothing-ready" });
  }, 120_000);

  it("asks for new prices after a day, and starts only one pricing at a time", async () => {
    const f = await fixture(pools.marketplace, 2, 2);
    const [first, second] = await Promise.all([f.review.start(seller), f.review.start(seller)]);
    expect([first.review?.revision, second.review?.revision]).toEqual([1, 1]);
    await Promise.all([f.review.run(), f.review.run()]);
    const { revision } = (await f.review.read(seller)).review!;
    expect(revision).toBe(2);

    await pools.marketplace.query(
      "UPDATE marketplace_unlisted_stock_reviews SET priced_at = now() - interval '25 hours'",
    );
    expect((await f.review.read(seller)).review?.pricesExpired).toBe(true);
    await expect(f.review.confirm({ accountId: seller, revision }, context)).rejects.toMatchObject({
      code: "prices-expired",
    });
    await f.review.start(seller);
    await f.settle();
    const fresh = (await f.review.read(seller)).review!;
    expect(fresh).toMatchObject({ status: "ready", pricesExpired: false });
    expect((await f.review.confirm({ accountId: seller, revision: fresh.revision }, context)).review?.status).toBe(
      "listing",
    );
  });

  it("prices nothing while Pricing waits for a record, then asks again and prices the whole stock", async () => {
    const f = await fixture(pools.marketplace, 2, 2);
    let recorded = false;
    const openingPrices = vi.fn<OpeningPrices>(async ({ items }) =>
      recorded
        ? items.map(({ listingId }) => ({ listingId, amount: "4.99", currencyCode: "USD", basis: "rules" as const }))
        : { waitsFor: "account-terms" },
    );
    const review = createUnlistedStockRuntime({ db: pools.marketplace, listings: {} as never, openingPrices });
    const onWait = vi.fn();
    const stored = async () =>
      (
        await pools.marketplace.query<{ status: string; revision: number; waits: number; items: number }>(
          `SELECT status, revision, extract(epoch FROM available_at - now())::float8 AS waits,
             (SELECT count(*)::integer FROM marketplace_unlisted_stock_review_items) AS items
           FROM marketplace_unlisted_stock_reviews`,
        )
      ).rows[0]!;

    await f.review.start(seller);
    expect(await review.run(onWait)).toBe(0);
    expect(onWait.mock.calls).toEqual([[{ accountId: seller, waitsFor: "account-terms" }]]);
    const waiting = await stored();
    expect(waiting).toMatchObject({ status: "pricing", revision: 1, items: 0 });
    expect(waiting.waits).toBeGreaterThan(20);
    expect(waiting.waits).toBeLessThanOrEqual(30);
    // It is not asked again before it is due, so other sellers' reviews have their turn.
    expect(await review.run(onWait)).toBe(0);
    expect(openingPrices).toHaveBeenCalledTimes(1);

    recorded = true;
    await pools.marketplace.query("UPDATE marketplace_unlisted_stock_reviews SET available_at = now()");
    expect(await review.run(onWait)).toBe(2);
    expect(onWait).toHaveBeenCalledTimes(1);
    expect(await stored()).toMatchObject({ status: "ready", revision: 2, items: 2 });
    expect(await f.items("ready")).toMatchObject([{ priceAmount: "4.99" }, { priceAmount: "4.99" }]);
  });

  it.each(["active", "paused"])("leaves a draft the seller published by hand %s", async (status) => {
    const f = await fixture(pools.marketplace, 1, 1, async (listings, draft) => {
      await listings.publishListing({ ...draft, idempotencyKey: "published_by_hand_attempt" }, context);
      if (status === "paused")
        await listings.pauseListing({ ...draft, idempotencyKey: "paused_by_hand_attempt_01" }, context);
    });
    await f.review.start(seller);
    await f.settle();
    const { revision } = (await f.review.read(seller)).review!;
    await f.review.confirm({ accountId: seller, revision }, context);
    await f.settle();
    expect(await f.items("listed")).toMatchObject([{ inventoryItemId: "inv_0000", reason: null }]);
    expect(await f.listings()).toMatchObject([{ status }]);
  });

  it("keeps graded stock without its certification number as one draft the seller can finish", async () => {
    const f = await fixture(pools.marketplace, 2, 2);
    await f.graded("inv_0000");
    await f.review.start(seller);
    await f.settle();
    const { revision } = (await f.review.read(seller)).review!;
    await f.review.confirm({ accountId: seller, revision }, context);
    await f.settle();
    const [item] = await f.items("not-listed");
    expect(item).toMatchObject({
      inventoryItemId: "inv_0000",
      reason: "certification-number-required",
      listingId: expect.stringMatching(/^lst_/),
    });
    expect(await f.items("listed")).toMatchObject([{ inventoryItemId: "inv_0001" }]);
    const drafts = async () => (await f.listings()).filter((row) => row.inventory_item_id === "inv_0000");
    expect(await drafts()).toMatchObject([{ status: "draft", price_amount: "4.99" }]);

    // A worker that stopped before it could record the item ends with the same draft.
    await pools.marketplace.query(
      `UPDATE marketplace_unlisted_stock_review_items SET outcome = NULL, reason = NULL, listing_id = NULL
       WHERE inventory_item_id = 'inv_0000'`,
    );
    await pools.marketplace.query("UPDATE marketplace_unlisted_stock_reviews SET status = 'listing'");
    await f.settle();
    expect(await f.items("not-listed")).toEqual([item]);
    expect(await drafts()).toHaveLength(1);

    // Working prices out again leaves the draft to the seller.
    expect((await f.review.read(seller)).unlisted).toEqual({ items: 0, units: 0 });
    await f.review.start(seller);
    await f.settle();
    const again = (await f.review.read(seller)).review!;
    await expect(f.review.confirm({ accountId: seller, revision: again.revision }, context)).rejects.toMatchObject({
      code: "nothing-ready",
    });
    expect(await drafts()).toHaveLength(1);

    // With its number, only the photos every graded card needs are left.
    const draft = { accountId: seller, listingId: item!.listingId! };
    await f.runtime.setListingCertificationNumber(
      { ...draft, certificationNumber: "12345678", idempotencyKey: "certification_attempt_0001" },
      context,
    );
    await expect(
      f.runtime.publishListing({ ...draft, idempotencyKey: "publish_certified_attempt_01" }, context),
    ).rejects.toThrow("Listing evidence is incomplete.");
  });

  it("does not list an item that was sold or listed after it was priced", async () => {
    const f = await fixture(pools.marketplace, 3, 3);
    await f.review.start(seller);
    await f.settle();
    const { revision } = (await f.review.read(seller)).review!;
    await f.hold("inv_0000", 1);
    await f.draft("inv_0001");
    await f.review.confirm({ accountId: seller, revision }, context);
    await f.settle();
    expect(await f.items("not-listed")).toMatchObject([
      { inventoryItemId: "inv_0000", reason: "out-of-stock" },
      { inventoryItemId: "inv_0001", reason: "already-listed" },
    ]);
    expect(await f.items("listed")).toMatchObject([{ inventoryItemId: "inv_0002" }]);
  });
});

async function fixture(
  pool: PgTransactionalPool,
  items: number,
  pricedItems: number,
  /** What the seller does with a draft between its creation and the worker's publish. */
  onDraft?: (
    listings: ReturnType<typeof createMarketplaceListingRuntime>,
    draft: Readonly<{ accountId: string; listingId: string }>,
  ) => Promise<void>,
) {
  const store = createPostgresEventStore({ pool });
  const listings = createMarketplaceListingRuntime({
    eventStore: store,
    db: pool,
    checkpointStore: createPostgresProjectionStore({ db: pool }),
    commercialTermsResolver: {
      resolveListingTerms: async ({ amount, accountId }: { amount: string; accountId: string }) => ({
        accountId,
        accountType: "business",
        basisAmount: amount,
        marketplaceSalesFeeUnitAmount: "0.50",
        sellerNetUnitAmount: "4.49",
        scheduleId: "cts_test",
        agreementId: null,
        resolvedAt: "2026-10-28T00:00:00.000Z",
      }),
    } as never,
  });
  const openingPrices: OpeningPrices = async ({ items: asked }) =>
    asked.map(({ listingId, inventoryItemId }) =>
      inventoryItemId < `inv_${String(pricedItems).padStart(4, "0")}` || inventoryItemId.startsWith("inv_a_")
        ? { listingId, amount: "4.99", currencyCode: "USD", basis: "rules" as const }
        : { listingId, amount: null, currencyCode: "USD", reason: "no-market-price" as const },
    );
  const review = createUnlistedStockRuntime({
    db: pool,
    listings: {
      ...listings,
      createListingForUnlistedStock: async (params, eventContext) => {
        const created = await listings.createListingForUnlistedStock(params, eventContext);
        await onDraft?.(listings, { accountId: params.accountId, listingId: created.listingId });
        return created;
      },
    },
    openingPrices,
  });
  const handlers = buildMarketplaceListingProjectionHandlers(pool);
  const projected = new Set<string>();
  async function project() {
    let afterGlobalPosition;
    for (;;) {
      const page = await store.readAll({ afterGlobalPosition, limit: 500 });
      for (const event of page) {
        if (!handlers[event.eventType] || projected.has(event.eventId)) continue;
        await handlers[event.eventType]!(toTransportEvent(event));
        projected.add(event.eventId);
      }
      if (page.length < 500) return;
      afterGlobalPosition = page.at(-1)!.globalPosition;
    }
  }
  await pool.query(
    `INSERT INTO marketplace_catalog_items (catalog_item_id, title, status, product_measure_snapshots)
     VALUES ('cat_test', 'Test Card', 'published', $1), ('cat_unmeasured', 'Unmeasured Box', 'published', '[]')`,
    [JSON.stringify([measure])],
  );
  await pool.query(
    `INSERT INTO marketplace_supply_locations (storage_location_id, account_id, name, ship_from_code, ship_from_address)
     VALUES ('loc_seller', $1, 'Main', 'CHI', $2), ('loc_other', 'acc_other', 'Main', 'CHI', $2)`,
    [seller, JSON.stringify(address)],
  );
  await pool.query(
    `INSERT INTO marketplace_supply_items
       (item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id, total_quantity)
     SELECT 'inv_' || lpad(number::text, 4, '0'), $1, 'cat_test', 'cat_test::', 'loc_seller', 1
     FROM generate_series(0, $2::integer - 1) AS number`,
    [seller, items],
  );
  return {
    review,
    runtime: listings,
    project,
    /** Runs the worker until it finds nothing to do, then lets the Listing pages catch up. */
    settle: async () => {
      while ((await review.run()) > 0 || ["pricing", "listing"].includes((await review.read(seller)).review!.status));
      await project();
    },
    items: (view: Parameters<typeof review.listReviewItems>[0]["view"]) =>
      review.listReviewItems({ accountId: seller, view, limit: 200, offset: 0 }),
    listings: async () =>
      (
        await pool.query<{
          inventory_item_id: string;
          status: string;
          price_amount: string;
          quantity_cap: number;
          follows_stock: boolean;
        }>(
          `SELECT inventory_item_id, status, price_amount::text AS price_amount, quantity_cap, follows_stock
           FROM marketplace_listing_pages`,
        )
      ).rows,
    stock: (itemId: string, catalogItemId: string, quantity: number, accountId = seller) =>
      pool.query(
        `INSERT INTO marketplace_supply_items
           (item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id, total_quantity)
         VALUES ($1, $2, $3, $3 || '::', $4, $5)`,
        [itemId, accountId, catalogItemId, accountId === seller ? "loc_seller" : "loc_other", quantity],
      ),
    /** Makes an item a graded card whose certification number the seller did not give. */
    graded: (itemId: string) =>
      pool.query("UPDATE marketplace_supply_items SET graded_card = $2 WHERE item_id = $1", [
        itemId,
        JSON.stringify({
          gradingCompany: "PSA",
          grade: "10",
          certificationNumber: null,
          population: null,
          conditionDescriptors: [],
        }),
      ]),
    hold: (itemId: string, quantity: number) =>
      pool.query(
        `INSERT INTO marketplace_supply_holds (hold_id, account_id, item_id, quantity, purpose, status)
         VALUES ($1, $2, $3, $4, 'order', 'active')`,
        [`hold_${itemId}`, seller, itemId, quantity],
      ),
    draft: async (inventoryItemId: string) => {
      await listings.createListing(
        {
          accountId: seller as never,
          inventoryItemId,
          priceAmount: "9.00",
          priceCurrencyCode: "USD",
          quantityCap: null,
          idempotencyKey: `draft_attempt_${inventoryItemId}`,
        },
        context,
      );
      await project();
    },
  };
}
