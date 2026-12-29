import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { inventoryDraftListingMessageSchema } from "@chase-sets/inventory-draft-listing";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { module as inventoryModule } from "../../../index";
import type { ListedSlab } from "../api/listed-slab-intake";
import type { InventoryProductSchema } from "../integrations/catalog/versioning";
import { buildInventoryItemProjectionHandlers } from "../read-model/projection";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for listed slab DB tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const accountId = "acc_slabs" as never;
const context: EventStoreContext = {
  tenantId: "tnt_slabs" as never,
  audit: { performedByUserId: "usr_slabs" as never, forAccountId: accountId },
};
const address = {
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
  dimension("company", "Grading Company", ["PSA", "CGC"], "graded"),
  dimension("grade", "Grade", ["9", "10"], "graded"),
];
const schema: InventoryProductSchema = {
  canonicalDimensionOrder: dimensions.map(({ dimensionId, dimensionName }) => ({ dimensionId, dimensionName })),
  dimensions,
};
const options = (company: string, grade: string) => [
  { dimensionId: "form", optionId: "graded" },
  { dimensionId: "company", optionId: company },
  { dimensionId: "grade", optionId: grade },
];
const slab = (change: Partial<ListedSlab> = {}): ListedSlab => ({
  accountId,
  source: "ebay:sandbox:110000000001",
  catalogItemId: "cat_card",
  selectedOptions: options("psa", "10"),
  certificationNumber: "12345678",
  storageLocationId: "loc_shelf",
  priceUsd: "125.5",
  ...change,
});

describeDb("adding a slab a seller already sells elsewhere", () => {
  let pools: Readonly<Record<"inventory", PgTransactionalPool>>;
  let services: ReturnType<typeof inventoryModule.createServices>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["inventory"], "listed_slabs");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  afterAll(async () => closeMultiContextTestPools(pools));
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    services = inventoryModule.createServices(pools.inventory, {});
    await pools.inventory.query(
      `INSERT INTO inventory_storage_locations (storage_location_id,account_id,name,ship_from_code,ship_from_address,is_archived)
       VALUES ('loc_shelf','acc_slabs','Shelf','S1',$1,false),('loc_old','acc_slabs','Old shelf','S2',$1,true),
         ('loc_bare','acc_slabs','No address','S3','{}',false),('loc_other','acc_other','Shelf','S1',$1,false)`,
      [JSON.stringify(address)],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_items (catalog_item_id,title,status,product_schema)
       VALUES ('cat_card','Dragonite','active',$1),('cat_draft','Dragonite','draft',$1),('cat_box','Booster box','active',NULL)`,
      [JSON.stringify(schema)],
    );
  });

  const events = async () =>
    (
      await pools.inventory.query<{ stream_id: string; event_type: string; payload: Record<string, unknown> }>(
        "SELECT stream_id,event_type,payload FROM event_store_events ORDER BY global_position",
      )
    ).rows;
  const drafts = async () =>
    (
      await pools.inventory.query<{ message: unknown }>(
        "SELECT message FROM inventory_import_draft_listing_outbox ORDER BY message_id",
      )
    ).rows.map(({ message }) => inventoryDraftListingMessageSchema.parse(message));
  const held = (id: string, company: string, number: string, quantity: number, account = "acc_slabs") =>
    pools.inventory.query(
      `INSERT INTO inventory_items (item_id,account_id,catalog_catalog_item_id,product_id,selected_options,storage_location_id,
         total_quantity,graded_card,updated_at) VALUES ($1,$2,'cat_card','p','[]','loc_shelf',$3,$4,now())`,
      [id, account, quantity, JSON.stringify({ gradingCompany: company, grade: "10", certificationNumber: number })],
    );

  it("adds one item with its certificate and one draft listing at its price, however often it is asked", async () => {
    const added = await services.listedSlabs.addListedSlab(slab(), context);
    expect(added).toMatchObject({ outcome: "added" });
    // The same listing again, even with another card, is the item it already became.
    expect(await services.listedSlabs.addListedSlab(slab(), context)).toEqual(added);
    expect(await services.listedSlabs.addListedSlab(slab({ selectedOptions: options("psa", "9") }), context)).toEqual(
      added,
    );
    const [created, ...rest] = await events();
    expect(rest).toEqual([]);
    const { itemId, listingId } = added as Extract<typeof added, { outcome: "added" }>;
    expect(created).toMatchObject({
      stream_id: "inventory.item-" + itemId,
      event_type: "inventory.item.created",
      payload: {
        totalQuantity: 1,
        storageLocationId: "loc_shelf",
        gradedCard: { gradingCompany: "PSA", grade: "10", certificationNumber: "12345678" },
        acquisitionCostAmount: null,
      },
    });
    const [draft, ...others] = await drafts();
    expect(others).toEqual([]);
    expect(draft!.snapshot).toMatchObject({
      inventoryItemId: itemId,
      priceAmount: "125.50",
      priceCurrencyCode: "USD",
      quantityCap: 1,
    });
    expect(draft!.messageId.replace("imr_", "lst_")).toBe(listingId);
  });

  it("adds a certificate once when two requests ask at the same moment", async () => {
    const answers = await Promise.all([1, 2, 3].map(() => services.listedSlabs.addListedSlab(slab(), context)));
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(await events()).toHaveLength(1);
    expect(await drafts()).toHaveLength(1);
  });

  it("refuses a second listing with the certificate of an item added from another, once that item can be read", async () => {
    await services.listedSlabs.addListedSlab(slab(), context);
    const [created] = await events();
    await buildInventoryItemProjectionHandlers(pools.inventory)["inventory.item.created"]!({
      data: created!.payload,
      streamVersion: 1,
      timing: { recordedAt: "2026-12-28T00:00:00Z" },
    } as never);
    expect(await services.listedSlabs.addListedSlab(slab({ source: "ebay:sandbox:110000000002" }), context)).toEqual({
      outcome: "refused",
      reason: "certificate",
    });
    expect(await events()).toHaveLength(1);
    expect(await drafts()).toHaveLength(1);
  });

  it("refuses a certificate any item has, also one that is sold out, and not another company's or seller's", async () => {
    await held("inv_sold", "PSA", "#1234 5678", 0);
    expect(await services.listedSlabs.addListedSlab(slab(), context)).toEqual({
      outcome: "refused",
      reason: "certificate",
    });
    expect(await events()).toEqual([]);
    expect(await services.listedSlabs.readKnownSlabs({ accountId, certificationNumbers: ["12345678", "999"] })).toEqual(
      [{ gradingCompany: "PSA", certificationNumber: "12345678" }],
    );
    await held("inv_other", "CGC", "12345678", 1, "acc_other");
    expect(
      await services.listedSlabs.addListedSlab(slab({ selectedOptions: options("cgc", "9") }), context),
    ).toMatchObject({
      outcome: "added",
    });
  });

  it.each([
    ["location", { storageLocationId: "loc_missing" }],
    ["location", { storageLocationId: "loc_old" }],
    ["location", { storageLocationId: "loc_bare" }],
    ["location", { storageLocationId: "loc_other" }],
    ["card", { catalogItemId: "cat_missing" }],
    ["card", { catalogItemId: "cat_draft" }],
    ["card", { catalogItemId: "cat_box" }],
    ["card", { selectedOptions: options("psa", "11") }],
    ["card", { selectedOptions: [{ dimensionId: "form", optionId: "raw" }] }],
  ] as const)("names the %s when that is what stops it, and writes nothing: %j", async (reason, change) => {
    expect(await services.listedSlabs.addListedSlab(slab(change), context)).toEqual({ outcome: "refused", reason });
    expect(await events()).toEqual([]);
    expect(await drafts()).toEqual([]);
  });

  it("keeps neither the item nor the draft when one of them can't be stored", async () => {
    await pools.inventory.query(
      "ALTER TABLE inventory_import_draft_listing_outbox ADD CONSTRAINT refuse_all CHECK (false) NOT VALID",
    );
    await expect(services.listedSlabs.addListedSlab(slab(), context)).rejects.toThrow("refuse_all");
    expect(await events()).toEqual([]);
  });

  it("refuses to add for another account than the one asking", async () => {
    await expect(
      services.listedSlabs.addListedSlab(slab({ accountId: "acc_other" as never }), context),
    ).rejects.toThrow("not authorized");
  });
});
