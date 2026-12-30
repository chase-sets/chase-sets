import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  composeModuleSchemaSql,
  createCheckpointKey,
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
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as marketplaceModule } from "../../../index";
import {
  evaluateListingEvidencePolicy,
  LISTING_EVIDENCE_LAUNCH_POLICY_VALUE,
} from "../../listing-evidence-policy/domain/policy";
import { createMarketplaceListingRuntime } from "../api/runtime";
import { listingTestCommand } from "./listing-attempt-test-support";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["catalog", "marketplace"] as const;
const catalogProjection = "marketplace-catalog-item-projection";
const accountId = "acc_seller";
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_seller" as never, forAccountId: accountId as never },
};
/** Facts the projection applies in one transaction: each item's creation and publication, not its category. */
const batchSize = 4;

describeDb("Publishing while Marketplace's copy of the Catalog is replayed", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "marketplace_catalog_replay");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.catalog.query(composeModuleSchemaSql({ schemaSql: "" }));
    await bootstrapContextDatabase(marketplaceModule, pools.marketplace);
    for (const item of ["photos", "plain"]) {
      await catalogFact(item, "created", { itemId: `cat_${item}`, languageCode: "en", title: "Test Card" });
      await catalogFact(item, "published", {});
    }
    // Catalog allows a category after publication, and staff did that here.
    await catalogFact("photos", "category-assigned", { categoryId: "ctg_photos" });
    await syncProjectionGroup(startWorker().catalog);
    await draft("photos");
    await draft("plain");
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  async function catalogFact(item: string, name: string, payload: JsonObject) {
    const store = createPostgresEventStore({ pool: pools.catalog });
    const streamId = `catalog.item-cat_${item}`;
    await store.appendToStream({
      streamId,
      expectedVersion: (await store.readStream({ streamId })).length || "no_stream",
      context,
      events: [{ eventType: `catalog.catalog-item.${name}`, payload }],
    });
  }

  /** A worker that has just started, with the Catalog copy's own subscription and projection group. */
  function startWorker() {
    const target = pools.marketplace;
    const services = marketplaceModule.createServices(createProjectionAwarePool(target), {});
    const runners = marketplaceModule.buildSubscriptions!(services)
      .filter((subscription) => subscription.projectionName === catalogProjection)
      .map((subscription) =>
        createSubscriptionRunner("marketplace", target, pools.catalog, {
          ...subscription,
          batchSize,
          checkpointBatchSize: batchSize,
        }),
      );
    const [catalog] = resolveModuleProjectionGroups(
      [
        {
          contextName: "marketplace",
          pool: target,
          services,
          projectionHandlerSets: [],
          module: {
            ...marketplaceModule,
            eventSubscriptions: marketplaceModule.eventSubscriptions?.filter(
              (subscription) => subscription.projectionName === catalogProjection,
            ),
            eventReactions: [],
            buildProjectionGroups: () =>
              marketplaceModule.buildProjectionGroups().filter((group) => group.projectionName === catalogProjection),
          },
        },
      ],
      runners,
    );
    return { catalog: catalog! };
  }

  /** The API, with a stored rule that asks for photos of every item in one category. */
  function listings() {
    const db = pools.marketplace;
    const [launchRule] = LISTING_EVIDENCE_LAUNCH_POLICY_VALUE.rules;
    return createMarketplaceListingRuntime({
      eventStore: createPostgresEventStore({ pool: db }),
      db,
      checkpointStore: createPostgresProjectionStore({ db }),
      listingEvidencePolicyEvaluator: {
        evaluate: async (facts) =>
          evaluateListingEvidencePolicy(
            {
              ...LISTING_EVIDENCE_LAUNCH_POLICY_VALUE,
              rules: [
                ...LISTING_EVIDENCE_LAUNCH_POLICY_VALUE.rules,
                {
                  ...launchRule!,
                  ruleId: "stored-photo-rule",
                  selector: { ...launchRule!.selector, options: [], categoryIds: ["ctg_photos"] },
                },
              ],
            },
            facts,
            { policyId: "pol_stored", policyVersion: 1, effectiveFrom: null, effectiveUntil: null },
          ),
      },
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
  }

  async function draft(item: string) {
    const catalogItemId = `cat_${item}`;
    await pools.marketplace.query(
      "UPDATE marketplace_catalog_items SET product_measure_snapshots = $2 WHERE catalog_item_id = $1",
      [
        catalogItemId,
        JSON.stringify([
          {
            catalogItemId,
            productId: `${catalogItemId}::`,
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
    await pools.marketplace.query(
      `INSERT INTO marketplace_supply_locations
         (storage_location_id, account_id, name, ship_from_code, ship_from_address, last_stream_version, updated_at)
       VALUES ('loc_test', $1, 'Main', 'CHI', $2, 1, now()) ON CONFLICT DO NOTHING`,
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
    await pools.marketplace.query(
      `INSERT INTO marketplace_supply_items
         (item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id, total_quantity,
          last_stream_version, updated_at)
       VALUES ($1, $2, $3, $4, 'loc_test', 1, 1, now())`,
      [`inv_${item}`, accountId, catalogItemId, `${catalogItemId}::`],
    );
    await listings().createListing(
      listingTestCommand("listing.create", {
        accountId: accountId as never,
        inventoryItemId: `inv_${item}`,
        priceAmount: "10.00",
        priceCurrencyCode: "USD",
        quantityCap: 1,
        listingIdOverride: `lst_${item}` as never,
      }),
      context,
    );
  }

  const publish = (item: string) =>
    listings().publishListing(listingTestCommand("listing.publish", { accountId, listingId: `lst_${item}` }), context);
  const eventCount = async () =>
    (await pools.marketplace.query("SELECT count(*)::int AS events FROM event_store_events")).rows[0];
  const catalogRows = async () =>
    (
      await pools.marketplace.query(
        "SELECT catalog_item_id, status, category_ids FROM marketplace_catalog_items ORDER BY catalog_item_id",
      )
    ).rows;
  const plainRow = { catalog_item_id: "cat_plain", status: "active", category_ids: [] };

  async function expectBothToWait() {
    const before = await eventCount();
    for (const item of ["photos", "plain"]) {
      await expect(publish(item)).rejects.toMatchObject({ name: "ListingItemDetailsLoadingError" });
    }
    expect(await eventCount()).toEqual(before);
  }
  async function expectBothJudged() {
    await expect(publish("photos")).rejects.toMatchObject({ name: "MarketplaceListingEvidenceIncompleteError" });
    await publish("plain");
    expect(await listings().loadListingState("lst_plain")).toMatchObject({ status: "active" });
  }

  /** What PostgreSQL leaves after a crash: every unlogged table is empty, every logged one is kept. */
  async function crash() {
    const { rows } = await pools.marketplace.query<{ name: string }>(
      `SELECT relname AS name FROM pg_class
       WHERE relnamespace = current_schema()::regnamespace AND relkind = 'r' AND relpersistence = 'u'`,
    );
    expect(rows.map((row) => row.name)).toContain("marketplace_catalog_items");
    await pools.marketplace.query(`TRUNCATE ${rows.map((row) => row.name).join(", ")}`);
  }

  it("asks for the photos of an item whose category came after its publication", expectBothJudged);

  it("waits after a crash until the replay has brought every category, and no longer", async () => {
    await crash();
    await expectBothToWait();

    const worker = startWorker();
    await resetProjectionGroup(worker.catalog);
    expect(await worker.catalog.subscriptionRunners[0]!.runOnce()).toMatchObject({ processed: batchSize });
    // Both items read as published, and nothing in their rows says that one of them has a category.
    expect(await catalogRows()).toEqual([{ ...plainRow, catalog_item_id: "cat_photos" }, plainRow]);
    await expectBothToWait();

    await syncProjectionGroup(startWorker().catalog);
    await expectBothJudged();
  });

  it("judges again once an operator's rebuild is done", async () => {
    await resetProjectionGroup(startWorker().catalog);
    await expect(publish("plain")).rejects.toMatchObject({ name: "ListingItemDetailsLoadingError" });
    await rebuildProjectionGroup(startWorker().catalog);
    await expectBothJudged();
  });

  it("waits for the one item whose Catalog facts are stopped", async () => {
    const subscription = marketplaceModule.eventSubscriptions!.find(
      (candidate) => candidate.projectionName === catalogProjection,
    )!;
    const stop = (state: string) =>
      pools.marketplace.query(
        `INSERT INTO event_projection_blocked_streams
           (projection_key, stream_id, first_blocked_global_position, first_blocked_stream_version,
            last_seen_global_position, state, updated_at)
         VALUES ($1, 'catalog.item-cat_plain', 1, 1, 1, $2, now())
         ON CONFLICT (projection_key, stream_id) DO UPDATE SET state = EXCLUDED.state`,
        [createCheckpointKey(subscription), state],
      );
    await stop("blocked");
    await expect(publish("plain")).rejects.toMatchObject({ name: "ListingItemDetailsLoadingError" });
    await expect(publish("photos")).rejects.toMatchObject({ name: "MarketplaceListingEvidenceIncompleteError" });
    await stop("resolved");
    await expectBothJudged();
  });
});
