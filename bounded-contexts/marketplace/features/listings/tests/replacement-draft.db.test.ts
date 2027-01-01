import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { module as marketplaceModule } from "../../../index";
import { createMarketplaceReplacementDraftPort } from "../api/replacement-draft";
import { createMarketplaceListingRuntime } from "../api/runtime";
import { listingTestCommand } from "./listing-attempt-test-support";
import { recordedInventoryItem } from "./recorded-inventory-item-test-support";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for replacement draft DB tests.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const accountId = "acc_seller";
const context: EventStoreContext = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_seller" as never, forAccountId: accountId as never },
};
const address = {
  name: "Seller",
  line1: "1 Main St",
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
};
const card = (grade: string) => ({
  gradedCard: {
    gradingCompany: "CGC",
    grade,
    certificationNumber: "12345678",
    population: null,
    conditionDescriptors: [],
  },
  selectedOptions: [{ dimensionId: "grade", optionId: grade }],
  catalogItemId: "cat_test",
  productId: "cat_test::grade=" + grade,
  totalQuantity: 1,
});
const items: Record<string, ReturnType<typeof card>> = { inv_old: card("9.5"), inv_new: card("10") };
const measure = (grade: string) => ({
  catalogItemId: "cat_test",
  productId: items[grade]!.productId,
  selectedOptions: items[grade]!.selectedOptions,
  measureVersion: "pm_test",
  unitLengthInches: 5.4,
  unitWidthInches: 3.2,
  unitHeightInches: 0.3,
  unitWeightOunces: 1.8,
  physicalFlags: [],
  stackBehavior: "rigid-additive",
  source: "profile",
  confidence: "measured",
});
const picture = async (shade: number) =>
  new Uint8Array(
    await sharp({ create: { width: 60, height: 80, channels: 3, background: { r: shade, g: 90, b: 40 } } })
      .composite([
        { input: { create: { width: 10, height: 10, channels: 3, background: "white" } }, top: 20, left: 20 },
      ])
      .jpeg()
      .toBuffer(),
  );

describeDb("making a corrected card's draft again", () => {
  let pools: Readonly<Record<"marketplace", PgTransactionalPool>>;
  let listings: ReturnType<typeof createMarketplaceListingRuntime>;
  let drafts: ReturnType<typeof createMarketplaceReplacementDraftPort>;
  let files: Map<string, Uint8Array>;
  /** Files that can still be written before storage stops. */
  let writes: number;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      ["marketplace"],
      "marketplace_replacement_drafts",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    const pool = pools.marketplace;
    await pool.query(marketplaceModule.schemaSql);
    await pool.query(
      "INSERT INTO marketplace_catalog_items (catalog_item_id, title, status, product_measure_snapshots) VALUES ('cat_test', 'Dragonite', 'published', $1)",
      [JSON.stringify([measure("inv_old"), measure("inv_new")])],
    );
    files = new Map();
    writes = Infinity;
    const quote = (accountId: string, amount: string) => ({
      accountId,
      accountType: "business" as const,
      basisAmount: amount,
      marketplaceSalesFeeUnitAmount: "0.50",
      sellerNetUnitAmount: "9.50",
      scheduleId: "cts_test",
      agreementId: null,
      resolvedAt: "2026-10-28T00:00:00.000Z",
    });
    listings = createMarketplaceListingRuntime({
      eventStore: createPostgresEventStore({ pool }),
      db: pool,
      checkpointStore: createPostgresProjectionStore({ db: pool }),
      commercialTermsResolver: {
        resolveListingTerms: async (asked: { amount: string; accountId: string }) =>
          quote(asked.accountId, asked.amount),
      } as never,
      inventoryItemGradedCardAuthority: {
        resolve: async ({ inventoryItemId }) => recordedInventoryItem(items[inventoryItemId]),
      },
      inventoryCurrentItemAuthority: {
        resolve: async ({ inventoryItemId }) => ({
          catalogItemId: items[inventoryItemId]!.catalogItemId,
          productId: items[inventoryItemId]!.productId,
          storageLocation: {
            storageLocationId: "loc_1",
            name: "Shelf",
            shipFromCode: "CHI",
            shipFromAddress: address as never,
            status: "active",
          },
          totalQuantity: 1,
          availableQuantity: 1,
          acquisitionCostAmount: null,
          acquisitionCostCurrencyCode: null,
        }),
      },
      listingPhotoStorage: {
        putObject: async ({ key, body }) => {
          if (writes-- <= 0) throw new Error("storage stopped");
          files.set(key, body);
          return { key, publicUrl: "https://photos.invalid/" + key };
        },
        getObject: async (key) => (files.has(key) ? { body: files.get(key)!, contentType: "image/webp" } : null),
        deleteObjects: async (keys) => keys.forEach((key) => files.delete(key)),
      },
    });
    drafts = createMarketplaceReplacementDraftPort(() => ({ listings }));
  });

  const old = { accountId, itemId: "inv_old", earlierItemIds: [] };
  const corrected = { accountId, itemId: "inv_new", earlierItemIds: ["inv_old"] };
  const list = async (itemId: string, listingId: string, photos = 2) => {
    const made = await listings.createListingFromInventorySnapshot(
      listingTestCommand("listing.create", {
        accountId,
        inventoryItemId: itemId,
        ...items[itemId]!,
        storageLocationId: "loc_1",
        storageLocationName: "Shelf",
        shipFromCode: "CHI",
        shipFromAddress: address as never,
        acquisitionCostAmount: null,
        priceAmount: "125.00",
        priceCurrencyCode: "USD",
        quantityCap: null,
        listingIdOverride: listingId as never,
        listingPhotoUploads: await Promise.all(
          [...Array(photos).keys()].map(async (index) => ({
            body: await picture(10 + index * 30),
            contentType: "image/jpeg",
            originalFilename: null,
            slotId: ["front", "back"][index] ?? null,
            viewKind: ["front", "back"][index] ?? null,
            capturedAt: "2026-12-01T00:00:00.000Z",
          })),
        ),
      }),
      context,
    );
    return made.listingId as string;
  };
  const state = (listingId: string) => listings.loadListingState(listingId);
  const created = async () =>
    (
      await pools.marketplace.query(
        "SELECT stream_id FROM event_store_events WHERE event_type='marketplace.listing.created'",
      )
    ).rows.length;

  it("withdraws every listing of the card and makes one draft with the price and photos of the last", async () => {
    await list("inv_old", "lst_first", 0);
    await list("inv_old", "lst_second");
    expect(await drafts.readListing(old)).toMatchObject({ unfinished: false });
    expect([...(await drafts.withdrawListings(old, context))].sort()).toEqual(["lst_first", "lst_second"]);
    expect(await drafts.withdrawListings(old, context)).toHaveLength(2);
    expect(await drafts.readListing(corrected)).toEqual({ listingId: null, unfinished: true });

    const made = await drafts.remakeDraft(corrected, context);
    expect(made).toEqual({ listingId: expect.stringMatching(/^lst_[0-9A-Z]{26}$/u), unfinished: false });
    const [before, after] = [await state("lst_second"), await state(made.listingId!)];
    expect(after).toMatchObject({
      status: "draft",
      inventoryItemId: "inv_new",
      productId: "cat_test::grade=10",
      gradedCard: { grade: "10", certificationNumber: "12345678" },
      priceAmount: "125.00",
      followsStock: true,
      quantityCap: 1,
    });
    const shown = ({ slotId, viewKind, capturedAt, uploadedAt, assetSet }: (typeof after.evidence)[number]) => ({
      slotId,
      viewKind,
      capturedAt,
      uploadedAt,
      hash: assetSet.sourceHash,
    });
    expect(after.evidence.map(shown)).toEqual(before.evidence.map(shown));
    for (const { photoId, assetSet } of after.evidence)
      for (const { storageKey } of [assetSet.source, ...assetSet.variants]) {
        expect(storageKey).toContain(`marketplace/listings/${made.listingId}/${photoId}/`);
        expect(files.has(storageKey)).toBe(true);
      }

    // Asking again, also twice at once, changes nothing.
    const again = await Promise.all([drafts.remakeDraft(corrected, context), drafts.remakeDraft(corrected, context)]);
    expect(again).toEqual([made, made]);
    expect(await created()).toBe(3);
    expect((await state(made.listingId!)).evidence).toHaveLength(2);
  });

  it("makes one draft when it is asked twice at once", async () => {
    await list("inv_old", "lst_first");
    await drafts.withdrawListings(old, context);
    const [one, two] = await Promise.all([
      drafts.remakeDraft(corrected, context),
      drafts.remakeDraft(corrected, context),
    ]);
    expect(one).toEqual(two);
    expect(await created()).toBe(2);
    expect((await state(one!.listingId!)).evidence).toHaveLength(2);
  });

  it("brings the photos later when storage stopped, and leaves no file behind", async () => {
    await list("inv_old", "lst_first");
    await drafts.withdrawListings(old, context);
    writes = 9;
    await expect(drafts.remakeDraft(corrected, context)).rejects.toThrow("storage stopped");
    const waiting = await drafts.readListing(corrected);
    expect(waiting).toEqual({ listingId: expect.any(String), unfinished: true });
    writes = Infinity;
    expect(await drafts.remakeDraft(corrected, context)).toEqual({ ...waiting, unfinished: false });
    expect((await state(waiting.listingId!)).evidence).toHaveLength(2);
    expect(files.size).toBe(4 * 7);
  });

  it("is finished without photos whose files are gone", async () => {
    await list("inv_old", "lst_first");
    await drafts.withdrawListings(old, context);
    files.clear();
    const made = await drafts.remakeDraft(corrected, context);
    expect(made).toEqual({ listingId: expect.any(String), unfinished: false });
    expect(await drafts.readListing(corrected)).toEqual(made);
  });

  it("makes the old draft again for a seller who stopped before the card moved", async () => {
    await list("inv_old", "lst_first");
    await drafts.withdrawListings(old, context);
    const made = await drafts.remakeDraft(old, context);
    expect(await state(made.listingId!)).toMatchObject({ inventoryItemId: "inv_old", gradedCard: { grade: "9.5" } });
    // Withdrawn and wanted again, it is another draft.
    await drafts.withdrawListings(old, context);
    expect((await drafts.remakeDraft(old, context)).listingId).not.toBe(made.listingId);
  });

  it("keeps the listing the seller made themselves, and makes nothing for a card that had none", async () => {
    expect(await drafts.remakeDraft(corrected, context)).toEqual({ listingId: null, unfinished: false });
    await list("inv_old", "lst_first");
    await drafts.withdrawListings(old, context);
    await list("inv_new", "lst_own", 0);
    expect(await drafts.readListing(corrected)).toEqual({ listingId: "lst_own", unfinished: false });
    expect(await drafts.remakeDraft(corrected, context)).toEqual({ listingId: "lst_own", unfinished: false });
    expect((await state("lst_own")).evidence).toEqual([]);
  });
});
