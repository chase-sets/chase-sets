import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { getEventCommitMetadata, runWithEventCommitMetadata } from "@chase-sets/event-core/consistency";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { module as inventoryModule } from "../../../index";
import { withInventoryMutationAttempt } from "../../../support/runtime-support/mutation-attempt";
import type { InventoryItemServices } from "../api/runtime";
import type { InventoryProductSchema } from "../integrations/catalog/versioning";
import { buildInventoryItemProjectionHandlers } from "../read-model/projection";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for listing stock DB tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const accountId = "acc_listing_stock" as never;
const context: EventStoreContext = {
  tenantId: "tnt_listing_stock" as never,
  audit: { performedByUserId: "usr_listing_stock" as never, forAccountId: accountId },
};
const shipFromAddress = {
  name: "Card Shop",
  line1: "1 Main St",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};
const dimension = (id: string, name: string, options: readonly string[], form?: string) => ({
  dimensionId: id,
  dimensionName: name,
  required: true,
  appliesWhen: form ? [{ dimensionId: "form", optionIds: [form] }] : [],
  allowedOptions: options.map((label) => ({ optionId: label.toLowerCase(), code: label.toLowerCase(), label })),
});
const dimensions = [
  dimension("form", "Form", ["Raw", "Graded"]),
  dimension("company", "Grading Company", ["PSA"], "graded"),
  dimension("grade", "Grade", ["10"], "graded"),
];
const schema: InventoryProductSchema = {
  canonicalDimensionOrder: dimensions.map(({ dimensionId, dimensionName }) => ({ dimensionId, dimensionName })),
  dimensions,
};
const selectedOptions = [
  { dimensionId: "form", optionId: "graded" },
  { dimensionId: "company", optionId: "psa" },
  { dimensionId: "grade", optionId: "10" },
];
type Request = Parameters<InventoryItemServices["ensureListingStock"]>[0];
type Evidence = NonNullable<Request["gradedCard"]>;
const tidy: Evidence = {
  gradingCompany: "PSA",
  grade: "10",
  certificationNumber: null,
  population: { populationAtGrade: 12, populationHigher: 0, source: "PSA registry", asOf: "2026-12-01" },
  conditionDescriptors: ["Sharp corners"],
};
const asSent: Evidence = {
  ...tidy,
  population: { populationAtGrade: 12, populationHigher: 0, source: " PSA registry ", asOf: "2026-12-01 " },
  conditionDescriptors: [" Sharp corners", "Sharp corners"],
};

describeDb("stock for a listing", () => {
  let pools: Readonly<Record<"inventory", PgTransactionalPool>>;
  let items: InventoryItemServices;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["inventory"], "listing_stock");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  afterAll(async () => closeMultiContextTestPools(pools));
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    items = inventoryModule.createServices(pools.inventory, {}).items;
    await pools.inventory.query(
      `INSERT INTO inventory_storage_locations (storage_location_id,account_id,name,ship_from_code,ship_from_address,is_archived)
       VALUES ('loc_shelf',$1,'Shelf','S1',$2,false)`,
      [accountId, JSON.stringify(shipFromAddress)],
    );
    await pools.inventory.query(
      "INSERT INTO inventory_catalog_items (catalog_item_id,title,status,product_schema) VALUES ('cat_card','Dragonite','active',$1)",
      [JSON.stringify(schema)],
    );
  });

  const events = async () =>
    (
      await pools.inventory.query<{
        event_id: string;
        stream_id: string;
        event_type: string;
        stream_version: string;
        payload: Record<string, unknown>;
      }>("SELECT event_id,stream_id,event_type,stream_version,payload FROM event_store_events ORDER BY global_position")
    ).rows;
  /** Brings the stock list up to every stored item event. */
  async function catchUp() {
    const handlers = buildInventoryItemProjectionHandlers(pools.inventory);
    for (const event of await events())
      if (event.stream_id.startsWith("inventory.item-"))
        await handlers[event.event_type as keyof typeof handlers]!({
          data: event.payload,
          streamVersion: Number(event.stream_version),
          timing: { recordedAt: "2026-12-28T00:00:00Z" },
        } as never);
  }
  const attempt = () => withInventoryMutationAttempt(context, randomUUID());
  const ensure = (gradedCard: Evidence, quantity = 1) =>
    items.ensureListingStock(
      { accountId, catalogItemId: "cat_card", selectedOptions, gradedCard, quantity, shipFromAddress },
      attempt(),
    );
  /** What a request would tell its client was committed. */
  const named = <T>(work: () => Promise<T>) =>
    runWithEventCommitMetadata(async () => {
      const result = await work().catch((error: unknown) => error);
      return { result, eventIds: getEventCommitMetadata().eventIds };
    });

  it("names the events it stored, and none when it is refused after making the place", async () => {
    const added = await named(() =>
      items.createItem(
        {
          accountId,
          catalogItemId: "cat_card",
          selectedOptions,
          certificationNumber: "12345678",
          storageLocationId: "loc_shelf",
          totalQuantity: 1,
        },
        attempt(),
      ),
    );
    const stored = await events();
    expect(stored.map(({ event_type }) => event_type)).toEqual(["inventory.item.created"]);
    expect(added.eventIds).toEqual(stored.map(({ event_id }) => event_id));

    const refused = await named(() => ensure({ ...tidy, certificationNumber: "12345678" }));
    expect(String(refused.result)).toContain("already in your inventory");
    expect(await events()).toEqual(stored);
    expect(refused.eventIds).toEqual([]);

    const kept = await named(() => ensure({ ...tidy, certificationNumber: "700" }));
    expect(kept.result).toMatchObject({ createdStorageLocation: true, createdInventoryItem: true });
    const both = (await events()).slice(1);
    expect(both.map(({ event_type }) => event_type)).toEqual([
      "inventory.storage-location.created",
      "inventory.item.created",
    ]);
    expect(kept.eventIds).toEqual(both.map(({ event_id }) => event_id));
  });

  it("finds the same item again when the evidence has space around it", async () => {
    const first = await ensure(asSent);
    expect(first).toMatchObject({ createdInventoryItem: true, snapshot: { gradedCard: tidy } });
    await catchUp();
    for (const evidence of [asSent, tidy])
      expect(await ensure(evidence)).toMatchObject({
        inventoryItemId: first.inventoryItemId,
        createdInventoryItem: false,
        adjustedQuantityBy: 0,
      });
    expect(await ensure(asSent, 3)).toMatchObject({
      inventoryItemId: first.inventoryItemId,
      createdInventoryItem: false,
      adjustedQuantityBy: 2,
    });
    expect((await events()).filter(({ event_type }) => event_type === "inventory.item.created")).toHaveLength(1);
  });

  it("finds an item an earlier release named after the evidence as it was sent", async () => {
    const itemIdFor = (gradedCard: Evidence, storageLocationId: string, productId: string) =>
      "inv_listing_stock_" +
      createHash("sha256")
        .update(
          JSON.stringify({
            accountId,
            catalogItemId: "cat_card",
            productId,
            selectedOptions,
            gradedCard,
            storageLocationId,
          }),
        )
        .digest("hex")
        .slice(0, 24);
    const { inventoryItemId, storageLocationId, snapshot } = await ensure(tidy);
    // An item whose evidence had nothing to tidy keeps its id.
    expect(inventoryItemId).toBe(itemIdFor(tidy, storageLocationId, snapshot.productId));
    // The same item, as a request with space in its evidence stored it before.
    const earlier = itemIdFor(asSent, storageLocationId, snapshot.productId);
    await pools.inventory.query(
      `INSERT INTO event_store_streams SELECT 'inventory.item-' || $1,current_version,updated_at
       FROM event_store_streams WHERE stream_id = 'inventory.item-' || $2`,
      [earlier, inventoryItemId],
    );
    await pools.inventory.query(
      `UPDATE event_store_events SET stream_id = 'inventory.item-' || $1, payload = jsonb_set(payload,'{itemId}',to_jsonb($1::text))
       WHERE stream_id = 'inventory.item-' || $2`,
      [earlier, inventoryItemId],
    );
    await pools.inventory.query("DELETE FROM event_store_streams WHERE stream_id = 'inventory.item-' || $1", [
      inventoryItemId,
    ]);
    await catchUp();
    expect(await ensure(asSent, 2)).toMatchObject({
      inventoryItemId: earlier,
      createdInventoryItem: false,
      adjustedQuantityBy: 1,
    });
    expect((await events()).filter(({ event_type }) => event_type === "inventory.item.created")).toHaveLength(1);
  });
});
