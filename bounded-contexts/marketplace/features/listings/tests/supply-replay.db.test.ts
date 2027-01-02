import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
  rebuildProjectionGroup,
  resetProjectionGroup,
  resolveModuleProjectionGroups,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as marketplaceModule } from "../../../index";
import { listingTestCommand } from "./listing-attempt-test-support";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["inventory", "marketplace"] as const;
const supplyProjection = "marketplace-inventory-supply-projection";
const stockReaction = "marketplace-listing-stock-reaction";
const supplyTables = ["marketplace_supply_holds", "marketplace_supply_items", "marketplace_supply_locations"];
const accountId = "acc_seller";
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_seller" as never, forAccountId: accountId as never },
};
/** Facts the supply projection applies in one transaction here, so that a replay can stop part way. */
const batchSize = 4;

describeDb("Listings while Marketplace's supply is replayed", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "marketplace_supply_replay");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.inventory.query(composeModuleSchemaSql({ schemaSql: "" }));
    await bootstrapContextDatabase(marketplaceModule, pools.marketplace);
    await sellSomeStock();
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  /** A worker that has just started: Marketplace's own services, subscriptions and projection groups. */
  function startWorker() {
    const target = pools.marketplace;
    const services = marketplaceModule.createServices(createProjectionAwarePool(target), {
      commercialTermsResolver: {
        resolveListingTerms: async ({ amount, accountId }: { amount: string; accountId: string }) => ({
          accountId,
          accountType: "business",
          basisAmount: amount,
          marketplaceSalesFeeUnitAmount: "0.50",
          sellerNetUnitAmount: "9.50",
          scheduleId: "cts_test",
          agreementId: null,
          resolvedAt: "2026-10-28T00:00:00.000Z",
        }),
      } as never,
    });
    const names = [supplyProjection, stockReaction];
    const runners = marketplaceModule.buildSubscriptions!(services)
      .filter((subscription) => names.includes(subscription.projectionName))
      .map((subscription) =>
        createSubscriptionRunner(
          "marketplace",
          target,
          subscription.sourceContextName === "inventory" ? pools.inventory : target,
          subscription.projectionName === supplyProjection
            ? { ...subscription, batchSize, checkpointBatchSize: batchSize }
            : subscription,
        ),
      );
    const groups = resolveModuleProjectionGroups(
      [
        {
          contextName: "marketplace",
          pool: target,
          services,
          projectionHandlerSets: [],
          module: {
            ...marketplaceModule,
            eventSubscriptions: marketplaceModule.eventSubscriptions?.filter(
              (subscription) => subscription.projectionName === supplyProjection,
            ),
            eventReactions: marketplaceModule.eventReactions?.filter(
              (reaction) => reaction.reactionName === stockReaction,
            ),
            buildProjectionGroups: () =>
              marketplaceModule.buildProjectionGroups().filter((group) => names.includes(group.projectionName)),
          },
        },
      ],
      runners,
    );
    const named = (name: string) => groups.find((group) => group.projectionName === name)!;
    return {
      listings: services.listings,
      supply: named(supplyProjection),
      reaction: named(stockReaction),
      catchUp: async () => {
        await syncProjectionGroup(named(supplyProjection));
        await syncProjectionGroup(named(stockReaction));
      },
    };
  }

  async function inventoryFact(streamId: string, eventType: string, payload: JsonObject) {
    const store = createPostgresEventStore({ pool: pools.inventory });
    await store.appendToStream({
      streamId,
      expectedVersion: (await store.readStream({ streamId })).length || "no_stream",
      context,
      events: [{ eventType, payload }],
    });
  }
  const stock = (itemId: string, totalQuantity: number) =>
    inventoryFact(`inventory.item-${itemId}`, "inventory.item.created", {
      itemId,
      accountId,
      catalogItemId: "cat_test",
      productId: "cat_test::",
      selectedOptions: [],
      gradedCard: null,
      storageLocationId: "loc_test",
      totalQuantity,
      acquisitionCostAmount: null,
    });
  const adjust = (itemId: string, quantityDelta: number) =>
    inventoryFact(`inventory.item-${itemId}`, "inventory.item.adjusted", { itemId, quantityDelta });
  const hold = (holdId: string, itemId: string, quantity: number) =>
    inventoryFact(`inventory.hold-${holdId}`, "inventory.hold.placed", {
      holdId,
      itemId,
      accountId,
      quantity,
      reason: "Ordering commitment",
      notes: null,
      purpose: "order",
      sourceRef: null,
      expiresAt: null,
    });
  const release = (holdId: string) =>
    inventoryFact(`inventory.hold-${holdId}`, "inventory.hold.released", {
      holdId,
      releasedAt: new Date().toISOString(),
      releaseReason: "checkout-expired",
    });

  /** One Listing that sold out, one that is on sale again, and one that offers everything that is left. */
  async function sellSomeStock() {
    const worker = startWorker();
    await pools.marketplace.query(
      `INSERT INTO marketplace_catalog_items (catalog_item_id, title, status, product_measure_snapshots)
       VALUES ('cat_test', 'Test Card', 'published', $1)`,
      [
        JSON.stringify([
          {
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
          },
        ]),
      ],
    );
    await inventoryFact("inventory.storage-location-loc_test", "inventory.storage-location.created", {
      storageLocationId: "loc_test",
      accountId,
      name: "Main",
      shipFromCode: "CHI",
      shipFromAddress: {
        name: "Seller",
        line1: "1 Main St",
        city: "Chicago",
        state: "IL",
        postalCode: "60601",
        country: "US",
      },
    });
    await stock("inv_sold", 4);
    await stock("inv_follow", 2);
    await adjust("inv_follow", 8);
    // The first batch ends here, with ten in stock where two are left.
    await adjust("inv_follow", -8);
    await stock("inv_live", 2);
    await worker.catchUp();
    await list("lst_sold", "inv_sold", 4);
    await list("lst_follow", "inv_follow", null);
    await list("lst_live", "inv_live", 2);
    await hold("hold_sold", "inv_sold", 4);
    await hold("hold_live", "inv_live", 2);
    await release("hold_live");
    await worker.catchUp();
    expect(await listed()).toEqual(settled);

    async function list(listingId: string, inventoryItemId: string, quantityCap: number | null) {
      await worker.listings.createListing(
        listingTestCommand("listing.create", {
          accountId: accountId as never,
          inventoryItemId,
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          quantityCap,
          listingIdOverride: listingId as never,
        }),
        context,
      );
      await worker.listings.publishListing(listingTestCommand("listing.publish", { accountId, listingId }), context);
    }
  }
  const settled = {
    lst_sold: ["paused", "inventory-capacity", 4],
    lst_follow: ["active", null, 2],
    lst_live: ["active", null, 2],
  };

  async function listed() {
    const { listings } = startWorker();
    return Object.fromEntries(
      await Promise.all(
        Object.keys(settled).map(async (listingId) => {
          const { status, pauseReason, quantityCap } = await listings.loadListingState(listingId);
          return [listingId, [status, pauseReason, quantityCap]];
        }),
      ),
    );
  }

  /** What was appended to Listings since `position`, in order. */
  async function listingChanges(position: string) {
    const { rows } = await pools.marketplace.query<{ stream_id: string; event_type: string }>(
      `SELECT stream_id, event_type FROM event_store_events
       WHERE stream_id LIKE 'marketplace.listing-%' AND global_position > $1::bigint ORDER BY global_position`,
      [position],
    );
    return rows.map((row) => [
      row.stream_id.replace("marketplace.listing-", ""),
      row.event_type.replace("marketplace.listing.", ""),
    ]);
  }
  const head = async () =>
    (
      await pools.marketplace.query<{ head: string }>(
        "SELECT max(global_position)::text AS head FROM event_store_events",
      )
    ).rows[0]!.head;

  async function supplyStatus({ supply }: ReturnType<typeof startWorker>) {
    for (const runner of supply.subscriptionRunners) await runner.refreshStatus();
    return supply.getStatus();
  }

  /** What PostgreSQL leaves after a crash or a failover: every unlogged table is empty, every logged one is kept. */
  async function crash() {
    const { rows } = await pools.marketplace.query<{ name: string }>(
      `SELECT relname AS name FROM pg_class
       WHERE relnamespace = current_schema()::regnamespace AND relkind = 'r' AND relpersistence = 'u'`,
    );
    expect(rows.map((row) => row.name)).toEqual(
      expect.arrayContaining(["event_projection_recovery_markers", "marketplace_catalog_items"]),
    );
    await pools.marketplace.query(`TRUNCATE ${rows.map((row) => row.name).join(", ")}`);
  }

  it("changes no Listing while a crash's replay goes through stock of the past", async () => {
    const before = await head();
    await crash();
    const worker = startWorker();
    expect(await supplyStatus(worker)).toMatchObject({ recoveryRequired: true });
    await worker.catchUp();
    expect(await listingChanges(before)).toEqual([]);
    expect(await listed()).toEqual(settled);
    expect(await supplyStatus(worker)).toMatchObject({ recoveryRequired: false, blockedStreamCount: 0 });
  });

  it("applies once what happened to the stock just before the crash, also when a second crash stops the replay", async () => {
    // Nothing has applied these yet: the sold out Listing has stock again, and the live one sells out.
    await release("hold_sold");
    await hold("hold_last", "inv_live", 2);
    const before = await head();
    await crash();
    const first = startWorker();
    await resetProjectionGroup(first.supply);
    expect(await first.supply.subscriptionRunners[0]!.runOnce()).toMatchObject({ processed: batchSize });
    expect(await listingChanges(before)).toEqual([]);

    await crash();
    await startWorker().catchUp();
    expect(await listingChanges(before)).toEqual([
      ["lst_sold", "evidence-requirements-refreshed"],
      ["lst_sold", "published"],
      ["lst_live", "paused"],
    ]);
    expect(await listed()).toEqual({
      ...settled,
      lst_sold: ["active", null, 4],
      lst_live: ["paused", "inventory-capacity", 2],
    });
  });

  it("raises no Listing that follows stock to a quantity the replay has only passed through", async () => {
    const before = await head();
    await crash();
    const worker = startWorker();
    await resetProjectionGroup(worker.supply);
    expect(await worker.supply.subscriptionRunners[0]!.runOnce()).toMatchObject({ processed: batchSize });
    // The reaction runs beside the replay and waits only for the fact that woke it.
    await resetProjectionGroup(worker.reaction);
    for (const runner of worker.reaction.subscriptionRunners) await runner.runOnce().catch(() => undefined);
    await startWorker().catchUp();
    expect(await listingChanges(before)).toEqual([]);
    expect(await listed()).toEqual(settled);
  });

  it("changes no Listing when an operator rebuilds the supply", async () => {
    const before = await head();
    await rebuildProjectionGroup(startWorker().supply);
    await startWorker().catchUp();
    expect(await listingChanges(before)).toEqual([]);
    expect(await listed()).toEqual(settled);
  });

  describe("storage locations", () => {
    const moved = { name: "New shelf", shipFromCode: "NYC", shipFromAddress: { line1: "2 New St", state: "NY" } };
    const move = (location: typeof moved) =>
      inventoryFact("inventory.storage-location-loc_test", "inventory.storage-location.updated", {
        storageLocationId: "loc_test",
        ...location,
      });
    const location = async () =>
      (
        await pools.marketplace.query(
          `SELECT name, ship_from_code, ship_from_address, is_archived, last_stream_version
           FROM marketplace_supply_locations WHERE storage_location_id = 'loc_test'`,
        )
      ).rows[0];

    it.each(["a crash", "an operator"])("never shows an older address while %s replays its facts", async (cause) => {
      await move({ ...moved, name: "Middle shelf" });
      await move(moved);
      await inventoryFact("inventory.storage-location-loc_test", "inventory.storage-location.archived", {
        storageLocationId: "loc_test",
      });
      await startWorker().catchUp();
      const settledLocation = {
        name: moved.name,
        ship_from_code: moved.shipFromCode,
        ship_from_address: moved.shipFromAddress,
        is_archived: true,
        last_stream_version: 4,
      };
      expect(await location()).toEqual(settledLocation);
      if (cause === "a crash") await crash();
      const worker = startWorker();
      await resetProjectionGroup(worker.supply);
      // The first batch holds the location's first fact and none of its later ones.
      expect(await worker.supply.subscriptionRunners[0]!.runOnce()).toMatchObject({ processed: batchSize });
      expect(await location()).toEqual(settledLocation);
      await startWorker().catchUp();
      expect(await location()).toEqual(settledLocation);
    });

    it("keeps the address of a row from before rows had a version, and still takes the next change", async () => {
      await move(moved);
      await startWorker().catchUp();
      await pools.marketplace.query("ALTER TABLE marketplace_supply_locations DROP COLUMN last_stream_version");
      await pools.marketplace.query("DELETE FROM bounded_context_schema_migrations WHERE migration_id = $1", [
        "20261230_marketplace_supply_location_stream_version",
      ]);
      const { rows: before } = await pools.marketplace.query("SELECT * FROM marketplace_supply_locations");
      await bootstrapContextDatabase(marketplaceModule, pools.marketplace);
      const { rows: after } = await pools.marketplace.query("SELECT * FROM marketplace_supply_locations");
      expect(after).toEqual(before.map((row) => ({ ...row, last_stream_version: null })));

      const worker = startWorker();
      await resetProjectionGroup(worker.supply);
      await worker.supply.subscriptionRunners[0]!.runOnce();
      expect(await location()).toMatchObject({ name: moved.name, last_stream_version: null });
      await startWorker().catchUp();
      expect(await location()).toMatchObject({ name: moved.name, last_stream_version: 2 });
      await move({ ...moved, name: "Newest shelf" });
      await startWorker().catchUp();
      expect(await location()).toMatchObject({ name: "Newest shelf", last_stream_version: 3 });
    });
  });

  it("keeps the supply tables through a crash", async () => {
    const { rows } = await pools.marketplace.query<{ name: string; persistence: string }>(
      `SELECT relname AS name, relpersistence AS persistence FROM pg_class
       WHERE relnamespace = current_schema()::regnamespace AND relname = ANY($1) ORDER BY relname`,
      [supplyTables],
    );
    expect(rows).toEqual(supplyTables.map((name) => ({ name, persistence: "p" })));
  });
});
