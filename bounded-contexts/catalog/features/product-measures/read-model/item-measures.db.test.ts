import { composeModuleSchemaSql } from "@chase-sets/bounded-context-runtime";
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
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { module as catalogModule } from "../../../index";
import { seedCatalogDatabase } from "../../../support/authoring-support/seed";
import { createProductMeasureRuntime } from "../api/runtime";
import {
  compareItemProductMeasuresSql,
  fillItemProductMeasures,
  type ItemProductMeasuresFillLine,
} from "./item-measures-fill";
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

  /** What the release before the item rows writes for a fact: the product rows alone. */
  async function writeAsThePreviousRelease(item: string, products: readonly Product[]) {
    await withPgTransaction(pool, async (db) => {
      await db.query("DELETE FROM catalog_resolved_product_measures WHERE catalog_item_id = $1", [item]);
      for (const measure of products) {
        await db.query(
          `INSERT INTO catalog_resolved_product_measures (
             product_id, catalog_item_id, selected_options, measure_snapshot, missing_reason, updated_at
           ) VALUES ($1, $2, $3, $4, NULL, now())
           ON CONFLICT (product_id) DO UPDATE SET
             catalog_item_id = EXCLUDED.catalog_item_id,
             selected_options = EXCLUDED.selected_options,
             measure_snapshot = EXCLUDED.measure_snapshot,
             missing_reason = EXCLUDED.missing_reason,
             updated_at = EXCLUDED.updated_at`,
          [measure.productId, item, JSON.stringify(measure.selectedOptions), JSON.stringify(measure)],
        );
      }
    });
  }

  async function compared() {
    return (
      await pool.query<{ products: number; only_products: number; only_items: number; different: number }>(
        compareItemProductMeasuresSql,
      )
    ).rows[0]!;
  }
  const level = (products: number) => ({ products, only_products: 0, only_items: 0, different: 0 });

  /** Each item row, and whether it carries the time of the item's newest product row. */
  async function itemRows() {
    const result = await pool.query<{
      catalog_item_id: string;
      measures: Product[];
      products: Record<string, [number, unknown]>;
      stamped: boolean | null;
    }>(
      `SELECT item.catalog_item_id, item.measures, item.products,
         item.updated_at = (
           SELECT max(product.updated_at) FROM catalog_resolved_product_measures AS product
           WHERE product.catalog_item_id = item.catalog_item_id
         ) AS stamped
       FROM catalog_item_product_measures AS item ORDER BY item.catalog_item_id`,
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
      stamped: true,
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
    expect(forms!.stamped).toBe(true);
    expect(await compared()).toEqual(level(4));

    // A later publication replaces the row, and one without products removes it.
    await write("ci_forms", [sleeved]);
    expect((await itemRows())[0]).toMatchObject({
      measures: [shared(sleeved)],
      products: { "ci_forms::form:sleeved|grade:-": [0, [{ dimensionId: "form", optionId: "sleeved" }]] },
    });
    expect(await compared()).toEqual(level(2));
    await write("ci_forms", []);
    expect((await itemRows()).map((row) => row.catalog_item_id)).toEqual(["ci_plain"]);
    expect(await compared()).toEqual(level(1));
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
    expect(
      (await itemRows()).map((row) => [Object.keys(row.products).sort(), row.measures.length, row.stamped]),
    ).toEqual([[["ci_whole::form:raw", "ci_whole::form:sleeved"], 1, true]]);
    expect(await compared()).toEqual(level(2));
  });

  /** 23 items as the release before wrote them: one to five products each, of one or two measures. */
  async function seedPreviousRelease() {
    const items = Array.from({ length: 23 }, (_, index) => `ci_${String(index + 1).padStart(4, "0")}`);
    await addItems(...items);
    let products = 0;
    for (const [index, item] of items.entries()) {
      const listed = Array.from({ length: (index % 5) + 1 }, (_, option) =>
        product(item, { form: `option-${option}` }, { unitWeightOunces: option % 2 === 0 ? 0.064 : 0.2 }),
      );
      products += listed.length;
      await writeAsThePreviousRelease(item, listed);
    }
    return { items, products };
  }

  it("fills the item rows in batches, and a second run finds nothing to do", async () => {
    const { products } = await seedPreviousRelease();
    // One item this release has already written, and so is level.
    await addItems("ci_0000");
    await write("ci_0000", [product("ci_0000", { form: "raw" }), product("ci_0000", { form: "sleeved" })]);
    const written = await itemRows();
    expect(await compared()).toMatchObject({ products: products + 2, only_products: products, only_items: 0 });

    const lines: ItemProductMeasuresFillLine[] = [];
    const summary = await fillItemProductMeasures(pool, { batchSize: 5, log: (line) => lines.push(line) });

    expect(summary).toMatchObject({ batches: 5, items: 24, written: 23, removed: 0 });
    expect(lines.map((line) => [line.type, line.batchSize, line.batches, line.items, line.written])).toEqual([
      ["catalog.item-product-measures-fill.batch", 5, 1, 5, 4],
      ["catalog.item-product-measures-fill.batch", 5, 2, 10, 9],
      ["catalog.item-product-measures-fill.batch", 5, 3, 15, 14],
      ["catalog.item-product-measures-fill.batch", 5, 4, 20, 19],
      ["catalog.item-product-measures-fill.batch", 5, 5, 24, 23],
      ["catalog.item-product-measures-fill.complete", 5, 5, 24, 23],
    ]);
    expect(lines[1]).toMatchObject({ lastItemId: "ci_0009" });
    expect(lines.at(-1)).toMatchObject({ removed: 0 });
    expect(await compared()).toEqual(level(products + 2));
    const filled = await itemRows();
    expect(filled).toHaveLength(24);
    expect(filled.every((row) => row.stamped)).toBe(true);
    // The row this release wrote is untouched.
    expect(filled[0]).toEqual(written[0]);

    const again: ItemProductMeasuresFillLine[] = [];
    expect(await fillItemProductMeasures(pool, { batchSize: 5, log: (line) => again.push(line) })).toMatchObject({
      batches: 5,
      items: 24,
      written: 0,
      removed: 0,
    });
    expect(again.map((line) => line.type)).toEqual(["catalog.item-product-measures-fill.complete"]);
    expect(await itemRows()).toEqual(filled);
  });

  it("fills an item with the row a publication writes for it", async () => {
    await addItems("ci_same");
    await write("ci_same", [
      product("ci_same", { form: "raw", grade: "-" }),
      product("ci_same", { form: "graded", grade: "nine" }, { unitWeightOunces: 2.1 }),
      product("ci_same", { form: "graded", grade: "ten" }, { unitWeightOunces: 2.1, physicalFlags: ["rigid"] }),
      product("ci_same", { form: "sleeved", grade: "-" }),
    ]);
    const written = await itemRows();
    expect(written[0]!.measures).toHaveLength(3);

    await pool.query("DELETE FROM catalog_item_product_measures");
    expect(await fillItemProductMeasures(pool, { log: () => undefined })).toMatchObject({ items: 1, written: 1 });

    expect(await itemRows()).toEqual(written);
  });

  it("goes on after it was stopped", async () => {
    const { products } = await seedPreviousRelease();
    const stop = new AbortController();

    await expect(
      fillItemProductMeasures(pool, { batchSize: 5, signal: stop.signal, log: () => stop.abort() }),
    ).rejects.toThrow();
    // The first batch is committed, and the rest is still to do.
    expect((await itemRows()).map((row) => row.catalog_item_id)).toEqual([
      "ci_0001",
      "ci_0002",
      "ci_0003",
      "ci_0004",
      "ci_0005",
    ]);

    expect(await fillItemProductMeasures(pool, { batchSize: 5, log: () => undefined })).toMatchObject({
      items: 23,
      written: 18,
    });
    expect(await compared()).toEqual(level(products));
  });

  it("keeps the row of a publication that commits while the fill waits for it", async () => {
    await addItems("ci_race");
    await writeAsThePreviousRelease("ci_race", [product("ci_race", { form: "raw" })]);
    const later = [product("ci_race", { form: "raw" }, { unitWeightOunces: 0.5 })];

    const publication = await pool.connect();
    try {
      await publication.query("BEGIN");
      await apply(publication, "ci_race", later);
      // The fill builds the row from the product rows it can see, the earlier ones, and then has to wait.
      let settled = false;
      const fill = fillItemProductMeasures(pool, { log: () => undefined }).finally(() => {
        settled = true;
      });
      let waiting = false;
      while (!settled && !waiting) {
        const blocked = await pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'WITH batch AS%'",
        );
        waiting = blocked.rows.length > 0;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      await publication.query("COMMIT");
      expect(await fill).toMatchObject({ items: 1, written: 0, removed: 0 });
    } finally {
      await publication.query("ROLLBACK").catch(() => undefined);
      publication.release();
    }

    expect(await itemRows()).toMatchObject([{ measures: [shared(later[0]!)], stamped: true }]);
    expect(await compared()).toEqual(level(1));
  });

  it("is not stopped by a product row without a measure", async () => {
    await addItems("ci_odd");
    await pool.query(
      `INSERT INTO catalog_resolved_product_measures (product_id, catalog_item_id, selected_options, measure_snapshot, missing_reason)
       VALUES ('ci_odd::form:raw', 'ci_odd', '[]', NULL, 'no-profile'), ('ci_odd::form:sleeved', 'ci_odd', '[]', '7', NULL)`,
    );

    expect(await fillItemProductMeasures(pool, { log: () => undefined })).toMatchObject({ items: 1, written: 1 });

    expect(await itemRows()).toMatchObject([
      { measures: expect.arrayContaining([null, 7]), products: { "ci_odd::form:raw": [expect.any(Number), []] } },
    ]);
  });

  it("lets a release go back: the product rows stay whole, and the next bootstrap levels the item rows", async () => {
    const items = ["ci_back_1", "ci_back_2", "ci_back_3", "ci_back_4"];
    await addItems(...items);
    for (const item of items.slice(0, 3)) {
      await write(item, [product(item, { form: "raw" }), product(item, { form: "sleeved" })]);
    }
    expect(await compared()).toEqual(level(6));

    // The release before runs again. It knows nothing of the item rows: it replaces one item's products, removes
    // another's and writes an item this release never saw.
    const replaced = [product("ci_back_1", { form: "graded" }, { unitWeightOunces: 2.1 })];
    await writeAsThePreviousRelease("ci_back_1", replaced);
    await writeAsThePreviousRelease("ci_back_2", []);
    await writeAsThePreviousRelease("ci_back_4", [product("ci_back_4", { form: "raw" })]);

    // Every reader of that release, and of this one, reads the product rows, which are whole.
    const reader = runtime();
    expect((await reader.listResolvedProductMeasures("ci_back_1")).map((row) => row.measure_snapshot)).toEqual(
      replaced,
    );
    expect(await reader.listResolvedProductMeasures("ci_back_2")).toEqual([]);
    expect(await reader.listResolvedProductMeasures("ci_back_3")).toHaveLength(2);
    expect(await reader.listResolvedProductMeasures("ci_back_4")).toHaveLength(1);
    expect(await compared()).toMatchObject({ products: 8, only_products: 2, only_items: 4 });

    // This release again: its bootstrap runs Catalog's seed, which fills first whatever it goes on to seed.
    await seedCatalogDatabase(pool, undefined, { enabledDataProfiles: [] });

    expect(await compared()).toEqual(level(4));
    expect((await itemRows()).map((row) => [row.catalog_item_id, row.stamped])).toEqual([
      ["ci_back_1", true],
      ["ci_back_3", true],
      ["ci_back_4", true],
    ]);
  });
});
