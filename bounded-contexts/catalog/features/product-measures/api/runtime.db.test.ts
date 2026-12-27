import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { createPgPool, createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  productMeasurePublicationCompleted,
  productMeasurePublicationPartRecorded,
} from "@chase-sets/product-measures";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { module as catalogModule } from "../../../index";
import { createProductMeasureRuntime } from "./runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for Product Measure database tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const resolvedType = "catalog.catalog-item.product-measures-resolved";
const context = {
  tenantId: "tnt_product_measures" as never,
  audit: { performedByUserId: "usr_product_measures" as never, forAccountId: "acc_product_measures" as never },
};

describeDb("resolving every Catalog Item's measures", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["catalog"], "catalog_product_measures_runtime");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createPgPool(urls.catalog, { max: 2 });
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ catalog: pool });
    await pool.query(catalogModule.schemaSql);
  });

  afterAll(async () => closeMultiContextTestPools({ catalog: pool }));

  // 120 items span three pages. Item 60 has so many Products that its publication is stored in parts.
  async function setup(items = 120) {
    const eventStore = createPostgresEventStore({ pool });
    const services = createProductMeasureRuntime({
      db: pool,
      eventStore,
      checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => undefined },
    });
    const form = (options: number) =>
      JSON.stringify([
        {
          dimensionId: "form",
          required: true,
          allowedOptionIds: Array.from({ length: options }, (_, index) => `option-${index}`),
        },
      ]);
    await pool.query(
      `INSERT INTO catalog_blueprints (blueprint_id, key, name, status, dimension_rules, canonical_dimension_order)
       VALUES ('bp_card', 'card', 'Card', 'active', $1, '["form"]'), ('bp_large', 'large', 'Large', 'active', $2, '["form"]')`,
      [form(2), form(255)],
    );
    await pool.query(
      `INSERT INTO catalog_items (catalog_item_id, status, blueprint_id)
       SELECT 'cat_' || lpad(number::text, 4, '0'), 'active', CASE number WHEN 60 THEN 'bp_large' ELSE 'bp_card' END
       FROM generate_series(1, $1::int) AS number`,
      [items],
    );
    const upsertProfile = (unitWeightOunces: number) =>
      services.upsertProfile({
        profileId: "p_card",
        key: "card",
        name: "Card",
        unitLengthInches: 3.5,
        unitWidthInches: 2.5,
        unitHeightInches: 0.012,
        unitWeightOunces,
        physicalFlags: ["bendable"],
        stackBehavior: "stackable-thickness",
        confidence: "measured",
      });
    await upsertProfile(0.064);
    return { eventStore, services, upsertProfile };
  }

  async function newestPublications() {
    const result = await pool.query<{
      item: string;
      event_type: string;
      stream_version: number;
      weight: string | null;
    }>(
      `SELECT DISTINCT ON (stream_id) replace(stream_id, 'catalog.product-measures-', '') AS item, event_type,
         stream_version::int, payload -> 'products' -> 0 ->> 'unitWeightOunces' AS weight
       FROM event_store_events ORDER BY stream_id, stream_version DESC`,
    );
    return new Map(result.rows.map((row) => [row.item, row]));
  }

  async function eventCount() {
    return (await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM event_store_events")).rows[0]!
      .count;
  }

  it("publishes every item once, then reads unchanged items by page and publishes nothing", async () => {
    const { services } = await setup();
    await services.resolveAllCatalogItemMeasures(context);

    const published = await newestPublications();
    expect(published.size).toBe(120);
    expect(published.get("cat_0060")).toMatchObject({ event_type: productMeasurePublicationCompleted });
    expect(published.get("cat_0060")!.stream_version).toBeGreaterThan(2);
    expect(published.get("cat_0001")).toMatchObject({ event_type: resolvedType, stream_version: 1, weight: "0.064" });
    const events = await eventCount();

    const query = vi.spyOn(pool, "query");
    await services.resolveAllCatalogItemMeasures(context);
    // The items, the profiles and the publications for each of three pages.
    const statements = query.mock.calls.length;
    query.mockRestore();
    expect(statements).toBe(9);
    expect(await eventCount()).toBe(events);
  });

  it("publishes again for every item a changed profile reaches", async () => {
    const { services, upsertProfile } = await setup();
    await services.resolveAllCatalogItemMeasures(context);
    const before = await newestPublications();

    await upsertProfile(0.07);
    await services.resolveAllCatalogItemMeasures(context);

    const after = await newestPublications();
    expect(after.get("cat_0060")!.stream_version).toBe(before.get("cat_0060")!.stream_version * 2);
    after.delete("cat_0060");
    expect(after.size).toBe(119);
    for (const [item, publication] of after)
      expect(publication, item).toMatchObject({ event_type: resolvedType, stream_version: 2, weight: "0.07" });
  });

  it("applies a profile that changes during the pass to every later page", async () => {
    const { services, upsertProfile } = await setup();
    await services.resolveAllCatalogItemMeasures(context);

    const original = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
    let pages = 0;
    const query = vi.spyOn(pool, "query").mockImplementation((async (...args: unknown[]) => {
      if (String(args[0]).includes("ORDER BY item.catalog_item_id") && ++pages === 2) await upsertProfile(0.07);
      return original(...args);
    }) as never);
    await services.resolveAllCatalogItemMeasures(context);
    query.mockRestore();

    const after = await newestPublications();
    expect(after.get("cat_0050")).toMatchObject({ stream_version: 1, weight: "0.064" });
    expect(after.get("cat_0051")).toMatchObject({ stream_version: 2, weight: "0.07" });
    expect(after.get("cat_0120")).toMatchObject({ stream_version: 2, weight: "0.07" });
  });

  it("repairs only the items whose newest event is not a complete publication", async () => {
    const { eventStore, services } = await setup();
    await services.resolveAllCatalogItemMeasures(context);
    const large = (await newestPublications()).get("cat_0060")!.stream_version;
    await pool.query("DELETE FROM event_store_streams WHERE stream_id = 'catalog.product-measures-cat_0001'");
    await eventStore.appendToStream({
      streamId: "catalog.product-measures-cat_0002",
      expectedVersion: 1,
      context,
      events: [
        {
          eventType: productMeasurePublicationPartRecorded,
          payload: { catalogItemId: "cat_0002", partIndex: 0, products: [] },
        },
      ],
    });
    await eventStore.appendToStream({
      streamId: "catalog.product-measures-cat_0060",
      expectedVersion: large,
      context,
      events: [
        {
          eventType: productMeasurePublicationCompleted,
          payload: { catalogItemId: "cat_0060", partCount: 1e30, productCount: 1, productsDigest: "0".repeat(64) },
        },
      ],
    });
    const events = await eventCount();

    await services.resolveAllCatalogItemMeasures(context);

    const repaired = await newestPublications();
    expect(repaired.get("cat_0001")).toMatchObject({ event_type: resolvedType, stream_version: 1 });
    expect(repaired.get("cat_0002")).toMatchObject({ event_type: resolvedType, stream_version: 3 });
    expect(repaired.get("cat_0060")).toMatchObject({
      event_type: productMeasurePublicationCompleted,
      stream_version: large * 2 + 1,
    });
    expect(await eventCount()).toBe(events + 2 + large);
  });

  it("finishes on an empty Catalog and on one that ends exactly at a page", async () => {
    const { services } = await setup(50);
    await services.resolveAllCatalogItemMeasures(context);
    expect(await eventCount()).toBe(50);

    await pool.query("DELETE FROM catalog_items");
    await services.resolveAllCatalogItemMeasures(context);
    expect(await eventCount()).toBe(50);
  });
});
