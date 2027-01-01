import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  rebuildProjectionGroup,
  resolveModuleProjectionGroups,
  resolveModuleSubscriptions,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import {
  createPgPool,
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { syntheticPublication } from "@chase-sets/event-core-postgres/measure-publication-test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { module as catalogModule } from "../../../index";
import { createProductMeasureRuntime } from "../api/runtime";
import { compareItemProductMeasuresSql } from "./item-measures-compare.test-support";
import { saveTestProfile } from "./profile-rows.test-support";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for Product Measure database tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const resolvedType = "catalog.catalog-item.product-measures-resolved";

type Product = Readonly<Record<string, unknown>>;

const product = (item: string, options: Readonly<Record<string, string>>, extra: Product = {}): Product => ({
  catalogItemId: item,
  productId: `${item}::${Object.entries(options)
    .map(([dimensionId, optionId]) => `${dimensionId}:${optionId}`)
    .join("|")}`,
  selectedOptions: Object.entries(options)
    .filter(([, optionId]) => optionId !== "-")
    .map(([dimensionId, optionId]) => ({ dimensionId, optionId })),
  measureVersion: "card:v1",
  unitLengthInches: 3.5,
  unitWidthInches: 2.5,
  unitHeightInches: 0.012,
  unitWeightOunces: 0.064,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-thickness",
  source: "profile",
  confidence: "measured",
  ...extra,
});

/** A measure as the item row keeps it: without the product's own id and selected options. */
const shared = ({ productId: _productId, selectedOptions: _selectedOptions, ...measure }: Product) => measure;

describeDb("a Catalog Item's Product Measures in one row", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["catalog"], "catalog_item_product_measures");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createPgPool(urls.catalog, { max: 4 });
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ catalog: pool });
    await pool.query(composeModuleSchemaSql(catalogModule));
  });

  afterAll(async () => closeMultiContextTestPools({ catalog: pool }));

  function runtime() {
    return createProductMeasureRuntime({
      db: pool,
      eventStore: createPostgresEventStore({ pool }),
      checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => undefined },
    });
  }

  async function addItems(...items: readonly string[]) {
    await pool.query(
      "INSERT INTO catalog_items (catalog_item_id) SELECT unnest($1::text[]) ON CONFLICT (catalog_item_id) DO NOTHING",
      [items],
    );
  }

  /** The projection's handler for a resolved publication, on the caller's connection. */
  async function apply(db: PgQueryable, item: string, products: unknown) {
    const handler = runtime().projectors[0]!.handlers[resolvedType]!;
    await handler(
      {
        streamId: `catalog.product-measures-${item}`,
        streamVersion: 1,
        eventType: resolvedType,
        data: { catalogItemId: item, products },
      } as never,
      { db },
    );
  }

  /** One fact as the projection applies it: in a transaction of its own. */
  const write = (item: string, products: unknown) => withPgTransaction(pool, (db) => apply(db, item, products));

  async function compared() {
    return (
      await pool.query<{ products: number; only_products: number; only_items: number; different: number }>(
        compareItemProductMeasuresSql,
      )
    ).rows[0]!;
  }
  const level = (products: number) => ({ products, only_products: 0, only_items: 0, different: 0 });

  /** Each item row, and whether it was written after the item's product rows, as a publication does. */
  async function itemRows() {
    const result = await pool.query<{
      catalog_item_id: string;
      measures: Product[];
      products: Record<string, [number, unknown]>;
      time: "published" | "behind" | "no products";
    }>(
      `SELECT item.catalog_item_id, item.measures, item.products,
         CASE WHEN newest.updated_at IS NULL THEN 'no products'
              WHEN item.updated_at > newest.updated_at THEN 'published'
              ELSE 'behind' END AS time
       FROM catalog_item_product_measures AS item
       LEFT JOIN LATERAL (
         SELECT max(product.updated_at) AS updated_at FROM catalog_resolved_product_measures AS product
         WHERE product.catalog_item_id = item.catalog_item_id
       ) AS newest ON true
       ORDER BY item.catalog_item_id`,
    );
    return result.rows;
  }
  async function productIds(item: string) {
    const result = await pool.query<{ product_id: string }>(
      "SELECT product_id FROM catalog_resolved_product_measures WHERE catalog_item_id = $1 ORDER BY product_id",
      [item],
    );
    return result.rows.map((row) => row.product_id);
  }

  it("writes the item row from the products it writes as rows", async () => {
    await addItems("ci_plain", "ci_forms");
    const plain = product("ci_plain", {});
    const raw = product("ci_forms", { form: "raw", grade: "-" });
    const sleeved = product("ci_forms", { form: "sleeved", grade: "-" });
    const graded = product("ci_forms", { form: "graded", grade: "ten" }, { unitWeightOunces: 2.1 });

    await write("ci_plain", [plain]);
    await write("ci_forms", [raw, graded, sleeved]);

    const [forms, single] = await itemRows();
    // An item with no dimension has the one product "<item>::" and no selected option.
    expect(single).toEqual({
      catalog_item_id: "ci_plain",
      measures: [shared(plain)],
      products: { "ci_plain::": [0, []] },
      time: "published",
    });
    // Two of the three products share a measure, which is kept once. A dimension that was left out is in the
    // product's id and not among its selected options.
    expect(forms!.measures).toHaveLength(2);
    expect(forms!.measures).toEqual(expect.arrayContaining([shared(raw), shared(graded)]));
    const place = (measure: Product) =>
      forms!.measures.findIndex((kept) => kept.unitWeightOunces === measure.unitWeightOunces);
    expect(forms!.products).toEqual({
      "ci_forms::form:raw|grade:-": [place(raw), [{ dimensionId: "form", optionId: "raw" }]],
      "ci_forms::form:sleeved|grade:-": [place(raw), [{ dimensionId: "form", optionId: "sleeved" }]],
      "ci_forms::form:graded|grade:ten": [
        place(graded),
        [
          { dimensionId: "form", optionId: "graded" },
          { dimensionId: "grade", optionId: "ten" },
        ],
      ],
    });
    expect(forms!.time).toBe("published");
    expect(await compared()).toEqual(level(4));

    // A later publication replaces the row, and one without products leaves a row without products.
    await write("ci_forms", [sleeved]);
    expect((await itemRows())[0]).toMatchObject({
      measures: [shared(sleeved)],
      products: { "ci_forms::form:sleeved|grade:-": [0, [{ dimensionId: "form", optionId: "sleeved" }]] },
    });
    expect(await compared()).toEqual(level(2));
    await write("ci_forms", []);
    expect((await itemRows())[0]).toEqual({
      catalog_item_id: "ci_forms",
      measures: [],
      products: {},
      time: "no products",
    });
    expect(await compared()).toEqual(level(1));

    // A publication without products writes no row for an item that has none, in Catalog or not.
    await addItems("ci_bare");
    await write("ci_bare", []);
    await write("ci_unknown", []);
    expect((await itemRows()).map((row) => row.catalog_item_id)).toEqual(["ci_forms", "ci_plain"]);
  });

  it("gets missing item rows back when the group is rebuilt, also from a publication stored in parts", async () => {
    await addItems("ci_one", "ci_parts");
    const eventStore = createPostgresEventStore({ pool });
    const append = (item: string, eventType: string, payload: unknown) =>
      eventStore.appendToStream({
        streamId: `catalog.product-measures-${item}`,
        expectedVersion: "any",
        context: {
          tenantId: "tnt_product_measures" as never,
          audit: { performedByUserId: "usr_product_measures" as never, forAccountId: "acc_product_measures" as never },
        },
        events: [{ eventType, payload: payload as JsonObject }],
      });
    const forms = ["raw", "sleeved", "graded"].map((form) => product("ci_parts", { form }));
    const { parts, completion } = await syntheticPublication(forms as never, 1, "ci_parts", 2);
    expect(parts).toHaveLength(2);
    for (const { type, data } of [...parts, completion]) await append("ci_parts", type, data);
    await append("ci_one", resolvedType, { catalogItemId: "ci_one", products: [product("ci_one", {})] });

    const services = catalogModule.createServices(createProjectionAwarePool(pool), {});
    const entry = {
      contextName: "catalog",
      mountRole: "active" as const,
      module: catalogModule,
      services,
      pool,
      projectionHandlerSets: services.projectors,
    };
    const group = resolveModuleProjectionGroups([entry], resolveModuleSubscriptions([entry])).find(
      (candidate) => candidate.projectionName === "catalog-product-measures-projection",
    )!;
    await syncProjectionGroup(group);
    const written = await itemRows();
    expect(written.map((row) => [row.catalog_item_id, Object.keys(row.products).length])).toEqual([
      ["ci_one", 1],
      ["ci_parts", 3],
    ]);

    // A database restored to a time before the item rows were written has a checkpoint past every publication.
    await pool.query("DELETE FROM catalog_item_product_measures");
    await syncProjectionGroup(group);
    expect(await itemRows()).toEqual([]);

    await rebuildProjectionGroup(group);
    expect(await itemRows()).toEqual(written);
  });

  it("keeps the last entry of a product that a publication names twice", async () => {
    await addItems("ci_twice");
    const first = product("ci_twice", { form: "raw" }, { unitWeightOunces: 1 });
    const other = product("ci_twice", { form: "sleeved" }, { unitWeightOunces: 1 });
    const last = { ...first, unitWeightOunces: 2 };

    await write("ci_twice", [first, other, last]);

    expect(await productIds("ci_twice")).toEqual(["ci_twice::form:raw", "ci_twice::form:sleeved"]);
    const [row] = await itemRows();
    expect(row!.measures).toHaveLength(2);
    expect(row!.measures[row!.products["ci_twice::form:raw"]![0]]).toEqual(shared(last));
    expect(row!.measures[row!.products["ci_twice::form:sleeved"]![0]]).toEqual(shared(other));
    expect(await compared()).toEqual(level(2));
  });

  it("changes both tables in one transaction or neither", async () => {
    await addItems("ci_whole");
    const kept = product("ci_whole", { form: "raw" });
    await write("ci_whole", [kept]);
    const before = await itemRows();

    // A product the product rows refuse: nothing of the publication is written.
    const { selectedOptions: _selectedOptions, ...unselected } = product("ci_whole", { form: "sleeved" });
    await expect(write("ci_whole", [product("ci_whole", { form: "graded" }), unselected])).rejects.toThrow(
      /selected_options/u,
    );
    expect(await productIds("ci_whole")).toEqual(["ci_whole::form:raw"]);
    expect(await itemRows()).toEqual(before);

    // Catalog's own write outside a projection opens the transaction itself. When the item row is refused, the
    // product rows it has already replaced go back too.
    await pool.query(
      `INSERT INTO catalog_blueprints (blueprint_id, key, name, status, dimension_rules, canonical_dimension_order)
       VALUES ('bp_card', 'card', 'Card', 'active', $1, '["form"]')`,
      [JSON.stringify([{ dimensionId: "form", required: true, allowedOptionIds: ["raw", "sleeved"] }])],
    );
    await pool.query(
      "UPDATE catalog_items SET status = 'active', blueprint_id = 'bp_card' WHERE catalog_item_id = 'ci_whole'",
    );
    await saveTestProfile(pool, {
      profileId: "p_card",
      key: "card",
      name: "Card",
      unitLengthInches: 3.5,
      unitWidthInches: 2.5,
      unitHeightInches: 0.012,
      unitWeightOunces: 0.064,
      physicalFlags: ["bendable"],
      stackBehavior: "stackable-thickness",
      confidence: "measured",
    });
    await pool.query(
      "ALTER TABLE catalog_item_product_measures ADD CONSTRAINT refused CHECK (updated_at IS NULL) NOT VALID",
    );
    await expect(runtime().resolveCatalogItemMeasures("ci_whole")).rejects.toThrow(/refused/u);
    expect(await productIds("ci_whole")).toEqual(["ci_whole::form:raw"]);
    expect(await itemRows()).toEqual(before);

    await pool.query("ALTER TABLE catalog_item_product_measures DROP CONSTRAINT refused");
    await runtime().resolveCatalogItemMeasures("ci_whole");
    expect(await productIds("ci_whole")).toEqual(["ci_whole::form:raw", "ci_whole::form:sleeved"]);
    expect((await itemRows()).map((row) => [Object.keys(row.products).sort(), row.measures.length, row.time])).toEqual([
      [["ci_whole::form:raw", "ci_whole::form:sleeved"], 1, "published"],
    ]);
    expect(await compared()).toEqual(level(2));
  });
});
