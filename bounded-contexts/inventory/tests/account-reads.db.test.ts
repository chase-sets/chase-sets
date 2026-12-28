import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { buildInventoryApi, type InventoryApiEnv } from "../api";
import { module as inventoryModule } from "../index";
import { withInventoryMutationAttempt } from "../support/runtime-support/mutation-attempt";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for Inventory account read DB tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

const dimensions = [
  {
    dimensionId: "condition",
    dimensionName: "Condition",
    required: true,
    appliesWhen: [],
    allowedOptions: [
      { optionId: "nm", code: "near-mint", label: "Near Mint" },
      { optionId: "lp", code: "lightly-played", label: "Lightly Played" },
    ],
  },
];
const readable = { canonicalDimensionOrder: [{ dimensionId: "condition", dimensionName: "Condition" }], dimensions };

type Answer = Readonly<{
  items: readonly Readonly<{ item_id: string; selected_options: unknown; product_summary: string | null }>[];
  cards: readonly Readonly<{ catalogItemId: string; choices: readonly unknown[] }>[];
  review: Readonly<{ needsYou: Readonly<{ items: readonly Readonly<{ skuId: string; action: { kind: string } }>[] }> }>;
}>;

describeDb("reading an account's inventory", () => {
  let pools: Readonly<Record<"inventory", PgTransactionalPool>>;
  let app: Hono<InventoryApiEnv>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["inventory"], "account_reads");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  afterAll(async () => closeMultiContextTestPools(pools));
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    app = new Hono<InventoryApiEnv>();
    app.onError(errorHandler);
    app.use("*", async (c, next) => {
      c.set("actor", { accountId: "acc_seller", permissions: ["inventory.view", "recovered-inventory.view"] });
      c.set("context", {
        tenantId: "tnt_seller",
        audit: { performedByUserId: "usr_seller", forAccountId: "acc_seller" },
      } as never);
      await next();
    });
    app.route("/", buildInventoryApi(inventoryModule.createServices(pools.inventory, {})));
    await pools.inventory.query(`INSERT INTO inventory_storage_locations
      (storage_location_id, account_id, name, ship_from_code, is_archived) VALUES
      ('loc_a', 'acc_seller', 'A', 'S1', false), ('loc_b', 'acc_seller', 'B', 'S1', false),
      ('loc_c', 'acc_seller', 'C', 'S1', false), ('loc_old', 'acc_seller', 'Old', 'S1', true),
      ('loc_other', 'acc_other', 'Other', 'S1', false)`);
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_items (catalog_item_id, title, status, product_schema) VALUES
        ('cat_read', 'Readable', 'active', $1::jsonb), ('cat_bad', 'Unreadable', 'active', '{}'::jsonb)`,
      [JSON.stringify(readable)],
    );
    await pools.inventory.query(`INSERT INTO inventory_items
      (item_id, account_id, catalog_catalog_item_id, product_id, selected_options, storage_location_id,
       total_quantity, updated_at) VALUES
      ('inv_1', 'acc_seller', 'cat_read', 'p1', '[{"dimensionId":"condition","optionId":"nm"}]', 'loc_a', 1, '2026-12-05Z'),
      ('inv_2', 'acc_seller', 'cat_read', 'p1', '[null,{"dimensionId":"condition","optionId":"nm"}]', 'loc_b', 2, '2026-12-04Z'),
      ('inv_3', 'acc_seller', 'cat_bad', 'p2', '[{"dimensionId":"condition","optionId":"lp"}]', 'loc_a', 3, '2026-12-03Z')`);
  });

  const read = async (path: string) => {
    const response = await app.request(path);
    return { status: response.status, body: (await response.json()) as Answer };
  };

  it("counts every storage location the seller asked about, not only those on the page", async () => {
    expect(await read("/storage-locations?limit=2")).toMatchObject({ status: 200, body: { total: 3, count: 2 } });
    expect(await read("/storage-locations?limit=2&includeArchived=true")).toMatchObject({
      body: { total: 4, count: 2 },
    });
    expect(await read("/storage-locations?limit=3")).toMatchObject({ body: { total: 3, count: 3 } });
    expect(await read("/storage-locations")).toMatchObject({ body: { total: 3, count: 3 } });
  });

  it("exports every item, and says which options could not be read", async () => {
    await pools.inventory.query(`INSERT INTO inventory_items
      (item_id, account_id, catalog_catalog_item_id, product_id, selected_options, storage_location_id,
       total_quantity, updated_at) VALUES
      ('inv_4', 'acc_seller', 'cat_read', 'p1', '[{"dimensionId":"condition"}]', 'loc_a', 4, '2026-12-02Z'),
      ('inv_5', 'acc_seller', 'cat_read', 'p1', '[{"dimensionId":"condition","optionId":" "}, 7]', 'loc_a', 5, '2026-12-01Z'),
      ('inv_6', 'acc_seller', 'cat_read', 'p1', '{"condition":"nm"}', 'loc_a', 6, '2026-11-30Z'),
      ('inv_7', 'acc_seller', 'cat_read', 'p1', '[]', 'loc_a', 7, '2026-11-29Z')`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const response = await app.request("/import-batches/exports/native-csv");
    const warned = warn.mock.calls;
    warn.mockRestore();

    expect(response.status).toBe(200);
    const rows = (await response.text()).split("\n");
    expect(rows[0]).toContain("option:condition,option:unreadable,");
    expect(rows.slice(1).map((row) => row.split(",").slice(0, 6))).toEqual([
      ["cat_read", "loc_a", "1", "", "nm", ""],
      ["cat_read", "loc_b", "2", "", "nm", "unreadable"],
      ["cat_bad", "loc_a", "3", "", "lp", ""],
      ["cat_read", "loc_a", "4", "", "unreadable", ""],
      ["cat_read", "loc_a", "5", "", "unreadable", "unreadable"],
      ["cat_read", "loc_a", "6", "", "", "unreadable"],
      ["cat_read", "loc_a", "7", "", "", ""],
    ]);
    expect(warned).toEqual([
      [
        "inventory.export.options-unreadable",
        {
          accountId: "acc_seller",
          itemCount: 4,
          items: [
            { itemId: "inv_2", options: 1 },
            { itemId: "inv_4", options: 1 },
            { itemId: "inv_5", options: 2 },
            { itemId: "inv_6", options: 1 },
          ],
        },
      ],
    ]);
  });

  it("refuses an exported row with an unreadable option when the file is imported again", async () => {
    const services = inventoryModule.createServices(pools.inventory, {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await pools.inventory.query(
      `UPDATE inventory_items SET catalog_catalog_item_id = 'cat_read', selected_options = '[{"dimensionId":"condition"}]'
       WHERE item_id = 'inv_3'`,
    );
    const csvText = await services.importBatches.getNativeCsvExport({ accountId: "acc_seller" as never });
    warn.mockRestore();
    const context = { tenantId: "tnt_seller", audit: { performedByUserId: "usr_seller", forAccountId: "acc_seller" } };
    const job = await services.importBatches.enqueueCreateBatchJob(
      { accountId: "acc_seller" as never, sourceKey: "native-csv", csvText },
      withInventoryMutationAttempt(context as never, randomUUID()),
    );
    for (let row = 0; row < 3; row += 1) {
      const claim = { claimOwnerId: "account-reads-synthetic", claimTtlMs: 30_000 };
      expect(await services.importBatches.processNextImportBatchJob(claim)).toBe(1);
    }
    const batch = await services.importBatches.getBatch(job.payload.batchId!, "acc_seller");
    expect(batch?.rows.map((row) => [row.status, row.validation_errors])).toEqual([
      ["accepted", []],
      ["rejected", ["Selected options cannot include unknown dimensions."]],
      ["rejected", ["Selected options must use an allowed option for Condition."]],
    ]);
  });

  it("lists items when one item's options or its card's choices cannot be read", async () => {
    const list = await read("/items");
    expect(list.status).toBe(200);
    expect(list.body.items.map((item) => [item.item_id, item.selected_options, item.product_summary])).toEqual([
      ["inv_1", [{ dimensionId: "condition", optionId: "nm" }], "Condition: Near Mint"],
      ["inv_2", [{ dimensionId: "condition", optionId: "nm" }], "Condition: Near Mint"],
      ["inv_3", [{ dimensionId: "condition", optionId: "lp" }], null],
    ]);
  });

  it("offers no way to count in a card whose choices cannot be read, and still offers the others", async () => {
    const { status, body } = await read("/stock-intake/cards?catalogItemIds=cat_bad,cat_read");
    expect(status).toBe(200);
    expect(body.cards.map((card) => [card.catalogItemId, card.choices.length])).toEqual([
      ["cat_bad", 0],
      ["cat_read", 2],
    ]);
  });

  it("reviews the other channel listings when one listing's card cannot be read", async () => {
    await pools.inventory.query(
      `INSERT INTO inventory_channel_sku_links
         (account_id, provider_key, sku_id, connection_id, evidence_digest, listing, state, reason, catalog_item_id,
          dimension_id, question_options, next_attempt_at, updated_at)
       SELECT 'acc_seller', 'tcgplayer', sku, 'conn_1', repeat('a', 64), '{}', 'needs-you', 'choose-details', card,
              'condition', '["nm","lp"]', now(), now()
       FROM (VALUES ('7001001', 'cat_bad'), ('7001002', 'cat_read')) AS link(sku, card)`,
    );
    const { status, body } = await read("/channel-skus");
    expect(status).toBe(200);
    expect(body.review.needsYou.items.map((item) => [item.skuId, item.action.kind])).toEqual([
      ["7001001", "ignore"],
      ["7001002", "choose-option"],
    ]);
  });

  it("tells the true total on a page past the last item", async () => {
    expect(await read("/items?offset=50")).toMatchObject({ status: 200, body: { items: [], total: 3 } });
  });

  it("tells the true total on a page past the last recovered item", async () => {
    expect(await read("/recovered-items?offset=50")).toMatchObject({ status: 200, body: { items: [], total: 0 } });
    await pools.inventory.query(`INSERT INTO inventory_recovered_items
      (recovered_item_id, return_shipment_id, remedy_id, custody_location_id, custody_identifier, status, received_at,
       updated_at) VALUES
      ('rcv_1', 'rsh_1', 'rem_1', 'cus_1', 'bin-1', 'quarantined', now(), now()),
      ('rcv_2', 'rsh_2', 'rem_2', 'cus_1', 'bin-2', 'sellable', now(), now())`);
    expect(await read("/recovered-items?offset=50")).toMatchObject({ body: { items: [], total: 2 } });
    expect(await read("/recovered-items?offset=50&status=sellable")).toMatchObject({ body: { items: [], total: 1 } });
  });

  const notWhole = ["ten", "1.5", "0.5", "250.5", "-1.5", "Infinity", "-Infinity", "NaN"];
  it.each([
    ...["/items", "/recovered-items", "/import-batches"].flatMap((path) =>
      notWhole.flatMap((number) => [`${path}?limit=${number}`, `${path}?offset=${number}`]),
    ),
    ...notWhole.map((number) => `/channel-skus/items?group=needs-you&limit=${number}`),
  ])("refuses a page that is not a whole number: %s", async (path) => {
    expect(await read(path)).toMatchObject({ status: 400, body: { error: { code: "invalid_query" } } });
  });

  it("still holds a page out of range within it", async () => {
    expect(await read("/items?limit=1000&offset=-5")).toMatchObject({
      status: 200,
      body: { count: 3, limit: 1000, offset: -5 },
    });
    expect(await read("/items?limit=0")).toMatchObject({ status: 200, body: { count: 1 } });
    expect(await read("/items?limit=-5")).toMatchObject({ status: 200, body: { count: 1 } });
    expect(await read("/recovered-items?limit=-5&offset=-5")).toMatchObject({ status: 200 });
    expect(await read("/import-batches?limit=-5")).toMatchObject({ status: 200 });
    expect(await read("/channel-skus/items?group=needs-you&limit=-5")).toMatchObject({ status: 200 });
    expect(await read("/recovered-items?limit=1000")).toMatchObject({ status: 200 });
    expect(await read("/import-batches?limit=1000&offset=-5")).toMatchObject({ status: 200 });
    expect(await read("/channel-skus/items?group=needs-you&limit=1000")).toMatchObject({ status: 200 });
  });

  it("answers for import work that does not say who asked for it as for work that is not there", async () => {
    await pools.inventory.query(`INSERT INTO inventory_import_batch_jobs
      (job_id, job_kind, status, payload, event_context, progress, created_at, updated_at) VALUES
      ('job_unowned', 'commit', 'queued', '{"accountId":"acc_seller","batchId":"imb_1"}', '{"tenantId":"tnt_seller"}',
       '{"total":1}', now(), now())`);
    expect((await read("/import-batches/jobs/job_unowned")).status).toBe(404);
  });
});
