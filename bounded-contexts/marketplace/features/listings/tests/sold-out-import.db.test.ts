import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { BcApiEntry, BcApiModule } from "@chase-sets/bounded-context-module";
import { bootstrapContextDatabase, drainContextRuntime } from "@chase-sets/bounded-context-runtime";
import {
  createMountedContextTestRuntime,
  createMultiContextTestSnapshots,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { module as inventoryModule } from "@chase-sets/inventory";
import {
  createInventoryCurrentItemAuthority,
  createInventoryItemGradedCardAuthority,
  withInventoryMutationAttempt,
  type InventoryServices,
} from "@chase-sets/inventory/server";
import type { ProductMeasureSnapshot } from "@chase-sets/product-measures";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import type { CommercialTermsResolver } from "../../../api";
import { module as marketplaceModule } from "../../../index";
import type { MarketplaceServices } from "../../../support/runtime-support/services";
import { listItemListings } from "../read-model/queries";
import { listingTestCommand } from "./listing-attempt-test-support";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

const NO_API_ENTRIES: readonly BcApiEntry[] = [];
// Neither context reads anything from these here, but every source they declare has to be mounted.
const sourceOnlyContexts = [
  "catalog",
  "identity",
  "ordering",
  "fulfillment",
  "platform-operations",
  "settlement",
  "pricing",
  "payments",
] as const;
type ContextName = "marketplace" | "inventory" | (typeof sourceOnlyContexts)[number];

function sourceOnlyModule(contextName: string) {
  return {
    contextName,
    routePrefix: `/api/${contextName}`,
    streamPrefix: `${contextName}.`,
    schemaSql: "",
    apiMounts: [],
    createServices: () => ({}),
    buildApis: () => NO_API_ENTRIES,
  } satisfies BcApiModule<Record<string, never>, PgTransactionalPool, Record<string, never>>;
}

const accountId = "acc_sold_out" as AccountId;
const catalogItemId = "cat_sold_out";
const productId = `${catalogItemId}::`;
const context: EventStoreContext = {
  tenantId: "tnt_sold_out" as never,
  audit: { performedByUserId: "usr_sold_out" as never, forAccountId: accountId },
};
const productMeasure: ProductMeasureSnapshot = {
  catalogItemId,
  productId,
  selectedOptions: [],
  measureVersion: "pm_sold_out",
  unitLengthInches: 3.5,
  unitWidthInches: 2.5,
  unitHeightInches: 0.01,
  unitWeightOunces: 0.1,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-thickness",
  source: "profile",
  confidence: "measured",
};
const commercialTermsResolver = {
  resolveListingTerms: async ({ accountId: seller, amount }) => ({
    accountId: seller,
    accountType: "business",
    basisAmount: amount,
    marketplaceSalesFeeUnitAmount: "1.00",
    sellerNetUnitAmount: "9.00",
    marketplaceSalesFeePercentageBps: 1000,
    marketplaceSalesFeeFixedAmount: "0.00",
    marketplaceSalesFeeCapAmount: null,
    shippingAllowancePercentageBps: 0,
    scheduleId: "cts_sold_out",
    agreementId: null,
    resolvedAt: "2026-10-28T12:00:00Z",
  }),
  resolveRecordedListingTerms: async () => {
    throw new Error("Unused recorded terms");
  },
  resolveOrderTerms: async () => {
    throw new Error("Unused order terms");
  },
  resolvePublicStandardListingTerms: async () => {
    throw new Error("Unused public terms");
  },
  openListingTermsSession: async () => {
    throw new Error("Unused bulk terms");
  },
} satisfies CommercialTermsResolver;

describeDb("a sold-out row in a marketplace file", () => {
  let snapshots: MultiContextTestSnapshots<ContextName> | undefined;
  let pools: Readonly<Record<ContextName, PgTransactionalPool>>;

  beforeAll(async () => {
    snapshots = await createMultiContextTestSnapshots(databaseBaseUrl!, "marketplace_sold_out_import", {
      marketplace: (pool: PgTransactionalPool) => bootstrapContextDatabase(marketplaceModule, pool),
      inventory: (pool: PgTransactionalPool) => bootstrapContextDatabase(inventoryModule, pool),
      ...(Object.fromEntries(
        sourceOnlyContexts.map((name) => [
          name,
          (pool: PgTransactionalPool) => bootstrapContextDatabase(sourceOnlyModule(name), pool),
        ]),
      ) as Record<(typeof sourceOnlyContexts)[number], (pool: PgTransactionalPool) => Promise<void>>),
    });
  });

  beforeEach(async () => {
    pools = await snapshots!.restore();
    await pools.marketplace.query(
      "INSERT INTO marketplace_catalog_items (catalog_item_id, title, status, product_measure_snapshots) VALUES ($1, 'Sold-out card', 'published', $2)",
      [catalogItemId, JSON.stringify([productMeasure])],
    );
    await pools.marketplace.query(
      "INSERT INTO marketplace_account_pages (account_id, display_name, status) VALUES ($1, 'Sold-out seller', 'active')",
      [accountId],
    );
    await pools.inventory.query("INSERT INTO inventory_catalog_items (catalog_item_id, status) VALUES ($1, 'active')", [
      catalogItemId,
    ]);
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_external_product_references (provider_key, external_key, catalog_item_id)
       VALUES ('ebay', 'listing:123456', $1)`,
      [catalogItemId],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_storage_locations
         (storage_location_id, account_id, name, ship_from_code, ship_from_address)
       VALUES ('loc_sold_out', $1, 'Shelf', 'MAIN', $2::jsonb)`,
      [
        accountId,
        JSON.stringify({
          name: "Seller",
          line1: "1 Main St",
          city: "Chicago",
          state: "IL",
          postalCode: "60601",
          country: "US",
        }),
      ],
    );
  });

  afterAll(async () => snapshots?.close());

  function seller() {
    const runtime = createMountedContextTestRuntime([
      {
        contextName: "marketplace",
        module: marketplaceModule,
        pool: pools.marketplace,
        ports: {
          commercialTermsResolver,
          inventoryItemGradedCardAuthority: {
            resolve: createInventoryItemGradedCardAuthority(pools.inventory).resolveInventoryItemGradedCard,
          },
          inventoryCurrentItemAuthority: {
            resolve: createInventoryCurrentItemAuthority(pools.inventory).resolveInventoryCurrentItem,
          },
        },
      },
      {
        contextName: "inventory",
        module: inventoryModule,
        pool: pools.inventory,
        ports: (services: Readonly<Record<string, unknown>>) => ({
          draftListingDelivery: (services.marketplace as MarketplaceServices).inventoryDraftListingConsumer,
        }),
      },
      ...sourceOnlyContexts.map((name) => ({
        contextName: name,
        mountRole: "source-only" as const,
        module: sourceOnlyModule(name),
        pool: pools[name],
        ports: {},
      })),
    ]);
    const { importBatches } = runtime.services.inventory as InventoryServices;
    const { listings } = runtime.services.marketplace as MarketplaceServices;
    const claim = { claimOwnerId: "sold-out-worker", claimTtlMs: 30_000 };
    const settle = () => drainContextRuntime(runtime);

    return {
      listings,
      settle,
      importFile: async (quantity: number, price = "10.00,USD") => {
        const created = await importBatches.enqueueCreateBatchJob(
          {
            accountId,
            sourceKey: "ebay-csv",
            quantityMode: "replace",
            defaultStorageLocationId: "loc_sold_out",
            csvText: `Item number,Available quantity,Current price,Currency\n123456,${quantity},${price}`,
          },
          withInventoryMutationAttempt(context, randomUUID()),
        );
        const batchId = created.payload.batchId!;
        expect(await importBatches.processNextImportBatchJob(claim)).toBe(1);
        await importBatches.enqueueCommitBatchJob(
          { accountId, batchId },
          withInventoryMutationAttempt(context, randomUUID()),
        );
        expect(await importBatches.processNextImportBatchJob(claim)).toBe(1);
        const delivery = await importBatches.processNextImportDraftListingDelivery();
        await settle();
        return { row: (await importBatches.getBatch(batchId, accountId))!.rows[0]!, delivery };
      },
      stock: async () =>
        (
          await pools.inventory.query<{ total_quantity: number }>(
            "SELECT total_quantity FROM inventory_items WHERE account_id = $1",
            [accountId],
          )
        ).rows.map((row) => row.total_quantity),
      buyable: async () =>
        (await listItemListings(pools.marketplace, productId)).map((row) => [row.listing_id, row.visible_quantity]),
      listingCount: async () =>
        (
          await pools.marketplace.query<{ count: number }>(
            "SELECT count(*)::integer AS count FROM marketplace_listing_pages",
          )
        ).rows[0]!.count,
    };
  }

  it("takes the stock to zero and its live listing off sale, without another draft", async () => {
    const shop = seller();

    const stocked = await shop.importFile(3);
    expect(stocked.delivery).toMatchObject({ outcome: "accepted" });
    const listingId = stocked.row.committed_listing_id!;
    await shop.listings.publishListing(listingTestCommand("listing.publish", { accountId, listingId }), context);
    await shop.settle();
    expect(await shop.stock()).toEqual([3]);
    expect(await shop.buyable()).toEqual([[listingId, 3]]);

    const soldOut = await shop.importFile(0);
    expect(soldOut.row).toMatchObject({
      status: "committed",
      validation_errors: [],
      set_quantity: 0,
      source_price_amount: "10.00",
      listing_price_amount: null,
      listing_quantity_cap: null,
      committed_listing_id: null,
    });
    expect(soldOut.delivery).toEqual({ outcome: "idle" });
    expect(await shop.stock()).toEqual([0]);
    expect(await shop.buyable()).toEqual([]);
    expect(await shop.listings.loadListingState(listingId)).toMatchObject({
      status: "paused",
      pauseReason: "inventory-capacity",
    });
    expect(await shop.listingCount()).toBe(1);
  });

  it("puts the same listing back on sale when a later file brings the stock back", async () => {
    const shop = seller();
    const listingId = (await shop.importFile(3)).row.committed_listing_id!;
    await shop.listings.publishListing(listingTestCommand("listing.publish", { accountId, listingId }), context);
    await shop.settle();
    await shop.importFile(0);
    expect(await shop.stock()).toEqual([0]);
    expect(await shop.buyable()).toEqual([]);

    const restocked = await shop.importFile(3, ",");
    expect(restocked.row).toMatchObject({ status: "committed", set_quantity: 3, committed_listing_id: null });
    expect(restocked.delivery).toEqual({ outcome: "idle" });
    expect(await shop.stock()).toEqual([3]);
    expect(await shop.buyable()).toEqual([[listingId, 3]]);
    expect(await shop.listings.loadListingState(listingId)).toMatchObject({ status: "active" });
    expect(await shop.listingCount()).toBe(1);
  });
});
