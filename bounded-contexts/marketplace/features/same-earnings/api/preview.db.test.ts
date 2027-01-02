import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { defaultPostagePolicy } from "@chase-sets/product-measures";
import { module as marketplaceModule } from "../../../index";
import { defaultEarningsRequest } from "../domain/rules";
import { createSameEarningsRuntime } from "./runtime";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for price preview DB tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;

const measure = {
  catalogItemId: "cat_one",
  productId: "cat_one::",
  selectedOptions: [],
  measureVersion: "1",
  unitLengthInches: 3.5,
  unitWidthInches: 2.5,
  unitHeightInches: 0.012,
  unitWeightOunces: 0.064,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-thickness",
  source: "profile",
  confidence: "measured",
};
const feeLocks = [
  {
    unitCount: 1,
    terms: {
      marketplaceSalesFeePercentageBps: 299,
      marketplaceSalesFeeFixedAmount: "0.00",
      marketplaceSalesFeeCapAmount: "25.00",
      shippingAllowancePercentageBps: 500,
      termsScheduleId: null,
      termsAgreementId: null,
      termsResolvedAt: "2027-01-02T00:00:00.000Z",
    },
    marketplaceSalesFeeUnitAmount: "0.15",
    sellerNetUnitAmount: "4.85",
    feeQuoteFingerprint: "fixture",
  },
];

describeDb("the price preview on Postgres", () => {
  let pool: PgTransactionalPool;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["marketplace"], "same_earnings_preview");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pool = createMultiContextTestPools(urls).marketplace;
    await resetMultiContextTestSchemas({ marketplace: pool });
    await pool.query(realtimeOutboxSchemaSql);
    await bootstrapContextDatabase(marketplaceModule, pool);
    const listings = [
      ["lst_dear", "acc_seller", "30.00", 1, "active", null],
      ["lst_mid", "acc_seller", "5.00", 3, "draft", null],
      ["lst_cheap", "acc_seller", "0.46", 1, "paused", "seller"],
      ["lst_sold", "acc_seller", "9.00", 1, "paused", "quantity-sold"],
      ["lst_gone", "acc_seller", "9.00", 1, "withdrawn", null],
      ["lst_other", "acc_other", "9.00", 1, "active", null],
      ["lst_held", "acc_seller", "8.00", 1, "active", null],
      ["lst_empty", "acc_seller", "8.00", 2, "paused", "inventory-capacity"],
      // Beside the draft lst_mid, from the same stock.
      ["lst_twin", "acc_seller", "5.00", 1, "active", null],
      ["lst_unknown", "acc_seller", "8.00", 2, "active", null],
    ] as const;
    // Stock in hand: one of the three is held, and two other listings have nothing left.
    const stock: Readonly<Record<string, number>> = { lst_mid: 3, lst_empty: 0, lst_cheap: 5 };
    for (const [listingId, accountId] of listings)
      if (listingId !== "lst_unknown" && listingId !== "lst_twin")
        await pool.query(
          `INSERT INTO marketplace_supply_items (
             item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id, total_quantity
           ) VALUES ($1, $2, 'cat_one', 'cat_one::', 'loc_one', $3)`,
          [listingId, accountId, stock[listingId] ?? 1],
        );
    for (const [holdId, itemId, status] of [
      ["hld_mid", "lst_mid", "active"],
      ["hld_held", "lst_held", "active"],
      ["hld_old", "lst_dear", "released"],
    ])
      await pool.query(
        `INSERT INTO marketplace_supply_holds (hold_id, account_id, item_id, quantity, status)
         VALUES ($1, 'acc_seller', $2, 1, $3)`,
        [holdId, itemId, status],
      );
    for (const [listingId, accountId, price, units, status, pauseReason] of listings)
      await pool.query(
        `INSERT INTO marketplace_listing_pages (
           listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id, item_title, price_amount,
           price_currency_code, quantity_cap, status, pause_reason, product_measure_snapshot, fee_locks
         ) VALUES ($1, $2, CASE $1 WHEN 'lst_twin' THEN 'lst_mid' ELSE $1 END, 'cat_one', 'cat_one::', 'Card', $3, 'USD', $4, $5, $6, $7::jsonb, $8::jsonb)`,
        [listingId, accountId, price, units, status, pauseReason, JSON.stringify(measure), JSON.stringify(feeLocks)],
      );
  });
  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ marketplace: pool });
  });

  it("prices the seller's own listings that can sell, dearest first, and totals all of them on every page", async () => {
    const services = createSameEarningsRuntime({
      db: pool,
      readOrderSaleTerms: async () => ({
        orderProtectionBps: 100,
        letterMinor: 149,
        parcelMinor: 499,
        parcelIncludedOunces: 4,
        parcelExtraOunceMinor: 32,
        postagePolicy: defaultPostagePolicy,
      }),
    });
    const at = (offset: number) =>
      services.preview({ accountId: "acc_seller", request: defaultEarningsRequest, limit: 2, offset });
    const first = await at(0);
    const second = await at(2);
    expect(first.items.map((row) => [row.listingId, row.channels?.["chase-sets"].priceMinor])).toEqual([
      ["lst_dear", 2_672],
      ["lst_mid", 405],
    ]);
    expect(second.items.map((row) => [row.listingId, row.channels?.["chase-sets"].priceMinor])).toEqual([
      ["lst_twin", 405],
      ["lst_cheap", 36],
    ]);
    expect([...first.items, ...second.items].map((row) => row.units)).toEqual([1, 1, 1, 1]);
    expect([first.nextOffset, second.nextOffset]).toEqual([2, null]);
    expect(first.totals).toEqual(second.totals);
    expect(first).toMatchObject({
      listingsLeftOut: 0,
      totals: {
        listings: 4,
        units: 4,
        channels: { tcgplayer: { priceMinor: 4_046 }, "chase-sets": { priceMinor: 2_672 + 2 * 405 + 36 } },
      },
    });
    const other = await services.preview({
      accountId: "acc_none",
      request: defaultEarningsRequest,
      limit: 50,
      offset: 0,
    });
    expect(other).toMatchObject({ items: [], nextOffset: null, listingsLeftOut: 0, totals: { listings: 0 } });
  });
});
