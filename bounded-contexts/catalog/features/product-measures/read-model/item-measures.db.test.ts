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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { module as catalogModule } from "../../../index";
import { seedCatalogDatabase } from "../../../support/authoring-support/seed";
import { createProductMeasureRuntime } from "../api/runtime";
import {
  compareItemProductMeasuresSql,
  fillItemProductMeasures,
  fillItemProductMeasuresAtBootstrap,
  fillItemProductMeasuresBatchSql,
  removeItemProductMeasuresWithoutProductsSql,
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

  // A transaction a failed test left open would hold the next test's reset.
  const heldOpen = new Set<() => Promise<void>>();
  afterEach(async () => {
    for (const undo of [...heldOpen]) await undo().catch(() => undefined);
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

  /**
   * Each item row, and how its time stands to the item's newest product row: a publication writes its row after
   * its product rows, the fill gives a row their time.
   */
  async function itemRows() {
    const result = await pool.query<{
      catalog_item_id: string;
      measures: Product[];
      products: Record<string, [number, unknown]>;
      time: "published" | "filled" | "behind" | "no products";
    }>(
      `SELECT item.catalog_item_id, item.measures, item.products,
         CASE WHEN newest.updated_at IS NULL THEN 'no products'
              WHEN item.updated_at > newest.updated_at THEN 'published'
              WHEN item.updated_at = newest.updated_at THEN 'filled'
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
  /** The rows without their time. */
  const contents = (rows: Awaited<ReturnType<typeof itemRows>>) => rows.map(({ time: _time, ...row }) => row);

  async function productIds(item: string) {
    const result = await pool.query<{ product_id: string }>(
      "SELECT product_id FROM catalog_resolved_product_measures WHERE catalog_item_id = $1 ORDER BY product_id",
      [item],
    );
    return result.rows.map((row) => row.product_id);
  }

  /** Resolves once a statement that starts with `text` waits for a lock. */
  async function waitsForLock(text: string) {
    for (let tries = 0; tries < 500; tries += 1) {
      const blocked = await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND left(query, $2) = $1",
        [text, text.length],
      );
      if (blocked.rows.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`No statement waited for a lock: ${text}`);
  }
  const fillBatchStart = "WITH behind AS";
  const itemRowStart = "WITH emptied AS";

  /** Runs `work` in a transaction that stays open until `finish` is called, or until the test ends. */
  async function held<T>(work: (db: PgQueryable) => Promise<T>) {
    const client = await pool.connect();
    let ended = false;
    const end = async (statement: "COMMIT" | "ROLLBACK") => {
      if (ended) return;
      ended = true;
      heldOpen.delete(undo);
      try {
        await client.query(statement);
      } finally {
        client.release();
      }
    };
    const undo = () => end("ROLLBACK");
    heldOpen.add(undo);
    try {
      await client.query("BEGIN");
      return { result: await work(client), finish: () => end("COMMIT") };
    } catch (error) {
      await undo().catch(() => undefined);
      throw error;
    }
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

  it("fills the items that are behind in batches, and a second run finds nothing to do", async () => {
    const { products } = await seedPreviousRelease();
    // One item this release has already written, and so is level, and one without any measures.
    await addItems("ci_0000", "ci_none");
    await write("ci_0000", [product("ci_0000", { form: "raw" }), product("ci_0000", { form: "sleeved" })]);
    const written = await itemRows();
    expect(await compared()).toMatchObject({ products: products + 2, only_products: products, only_items: 0 });

    const lines: ItemProductMeasuresFillLine[] = [];
    const summary = await fillItemProductMeasures(pool, { batchSize: 5, log: (line) => lines.push(line) });

    expect(summary).toMatchObject({ complete: true, batches: 5, items: 23, written: 23, removed: 0, itemsLeft: 0 });
    expect(lines).toMatchObject([
      { type: "catalog.item-product-measures-fill.batch", batchSize: 5, batches: 1, items: 5, written: 5 },
      { type: "catalog.item-product-measures-fill.batch", batches: 2, items: 10, lastItemId: "ci_0010" },
      { type: "catalog.item-product-measures-fill.batch", batches: 3, items: 15, written: 15 },
      { type: "catalog.item-product-measures-fill.batch", batches: 4, items: 20, written: 20 },
      { type: "catalog.item-product-measures-fill.batch", batches: 5, items: 23, lastItemId: "ci_0023" },
      { type: "catalog.item-product-measures-fill.complete", batchSize: 5, batches: 5, items: 23, removed: 0 },
    ]);
    expect(await compared()).toEqual(level(products + 2));
    const filled = await itemRows();
    expect(filled.map((row) => row.time)).toEqual(["published", ...Array.from({ length: 23 }, () => "filled")]);
    // The row this release wrote is untouched.
    expect(filled[0]).toEqual(written[0]);

    const again: ItemProductMeasuresFillLine[] = [];
    expect(await fillItemProductMeasures(pool, { batchSize: 5, log: (line) => again.push(line) })).toMatchObject({
      complete: true,
      batches: 0,
      items: 0,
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

    const filled = await itemRows();
    expect(contents(filled)).toEqual(contents(written));
    expect(filled[0]!.time).toBe("filled");
  });

  it("stops after the batch that passes its budget, and the next run goes on with what is left", async () => {
    const { products } = await seedPreviousRelease();

    // No time at all: each run still does one batch, says what is left and where it stopped.
    const runs: ItemProductMeasuresFillLine[][] = [];
    const left: (number | null)[] = [];
    for (;;) {
      const lines: ItemProductMeasuresFillLine[] = [];
      const summary = await fillItemProductMeasures(pool, {
        batchSize: 5,
        budgetMs: 0,
        log: (line) => lines.push(line),
      });
      runs.push(lines);
      left.push(summary.itemsLeft);
      if (summary.complete) break;
      expect(summary).toMatchObject({ batches: 1, items: 5, written: 5, removed: null });
      expect(runs.length).toBeLessThan(10);
    }

    expect(left).toEqual([18, 13, 8, 3, 0]);
    expect(runs[0]).toMatchObject([
      { type: "catalog.item-product-measures-fill.batch", items: 5, lastItemId: "ci_0005" },
      { type: "catalog.item-product-measures-fill.paused", budgetMs: 0, lastItemId: "ci_0005", itemsLeft: 18 },
    ]);
    // A later run starts where rows are missing, not at the first item.
    expect(runs[3]).toMatchObject([
      { type: "catalog.item-product-measures-fill.batch", items: 5, lastItemId: "ci_0020" },
      { type: "catalog.item-product-measures-fill.paused", itemsLeft: 3 },
    ]);
    // The run that ends the fill has passed its budget too, and leaves the check for rows without products.
    expect(runs[4]).toMatchObject([
      { type: "catalog.item-product-measures-fill.batch", items: 3, written: 3 },
      { type: "catalog.item-product-measures-fill.complete", items: 3, removed: null },
    ]);
    expect(await compared()).toEqual(level(products));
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
    // A bootstrap that is being stopped is told so, and not that the fill failed.
    await expect(
      fillItemProductMeasuresAtBootstrap(pool, { batchSize: 5, signal: stop.signal, log: () => undefined }),
    ).rejects.toThrow();

    expect(await fillItemProductMeasures(pool, { batchSize: 5, log: () => undefined })).toMatchObject({
      items: 18,
      written: 18,
    });
    expect(await compared()).toEqual(level(products));
  });

  describe("beside a publication of the same item", () => {
    const earlier = (item: string) => [product(item, { form: "raw" })];
    const later = (item: string) => [product(item, { form: "raw" }, { unitWeightOunces: 0.5 })];

    it("keeps the row of a publication that commits while the fill waits for it", async () => {
      await addItems("ci_race");
      await writeAsThePreviousRelease("ci_race", earlier("ci_race"));

      const publication = await held((db) => apply(db, "ci_race", later("ci_race")));
      // The fill builds the row from the product rows it can see, the earlier ones, and then has to wait.
      const fill = fillItemProductMeasures(pool, { log: () => undefined });
      await waitsForLock(fillBatchStart);
      await publication.finish();

      expect(await fill).toMatchObject({ complete: true, items: 1, written: 0, removed: 0 });
      expect(await itemRows()).toMatchObject([{ measures: [shared(later("ci_race")[0]!)], time: "published" }]);
      expect(await compared()).toEqual(level(1));
    });

    it("lets a publication write over a row the fill has not committed", async () => {
      await addItems("ci_new", "ci_old");
      // One item has no row yet. The other has a row that the release before has left behind.
      await writeAsThePreviousRelease("ci_new", earlier("ci_new"));
      await write("ci_old", earlier("ci_old"));
      await writeAsThePreviousRelease("ci_old", [product("ci_old", { form: "sleeved" })]);

      const fill = await held((db) => db.query(fillItemProductMeasuresBatchSql, ["", 100]));
      expect(fill.result.rows).toEqual([{ items: 2, last_item_id: "ci_old", written: 2 }]);
      const publications = Promise.all([write("ci_new", later("ci_new")), write("ci_old", later("ci_old"))]);
      await waitsForLock(itemRowStart);
      await fill.finish();
      await publications;

      expect(await itemRows()).toMatchObject([
        { catalog_item_id: "ci_new", measures: [shared(later("ci_new")[0]!)], time: "published" },
        { catalog_item_id: "ci_old", measures: [shared(later("ci_old")[0]!)], time: "published" },
      ]);
      expect(await compared()).toEqual(level(2));
      // The fill finds both level afterwards.
      expect(await fillItemProductMeasures(pool, { log: () => undefined })).toMatchObject({ items: 0, written: 0 });
    });

    it("does not bring back the products of an item that a publication has emptied", async () => {
      // Three items whose rows the release before has left behind.
      await addItems("ci_first", "ci_second", "ci_third");
      for (const item of ["ci_first", "ci_second", "ci_third"]) {
        await write(item, earlier(item));
        await writeAsThePreviousRelease(item, [product(item, { form: "sleeved" })]);
      }

      // The publication first: the fill waits for it and then keeps its row.
      const publication = await held((db) => apply(db, "ci_first", []));
      const waiting = fillItemProductMeasures(pool, { batchSize: 1, budgetMs: 0, log: () => undefined });
      await waitsForLock(fillBatchStart);
      await publication.finish();
      expect(await waiting).toMatchObject({ complete: false, items: 1, written: 0 });

      // The fill first: the publication waits for it and then empties the row.
      const fill = await held((db) => db.query(fillItemProductMeasuresBatchSql, ["ci_first", 1]));
      expect(fill.result.rows).toEqual([{ items: 1, last_item_id: "ci_second", written: 1 }]);
      const emptied = write("ci_second", []);
      await waitsForLock(itemRowStart);
      await fill.finish();
      await emptied;

      expect((await itemRows()).slice(0, 2)).toEqual([
        { catalog_item_id: "ci_first", measures: [], products: {}, time: "no products" },
        { catalog_item_id: "ci_second", measures: [], products: {}, time: "no products" },
      ]);
      // A whole run fills the third item and removes the two rows without products.
      expect(await fillItemProductMeasures(pool, { log: () => undefined })).toMatchObject({ written: 1, removed: 2 });
      expect((await itemRows()).map((row) => row.catalog_item_id)).toEqual(["ci_third"]);
      expect(await compared()).toEqual(level(1));
    });

    it("removes at the end of the fill a first row built while a publication emptied the item", async () => {
      // The one order the fill cannot see: the item has no row yet, so the publication finds none to empty.
      await addItems("ci_first");
      await writeAsThePreviousRelease("ci_first", earlier("ci_first"));

      const fill = await held((db) => db.query(fillItemProductMeasuresBatchSql, ["", 1]));
      await write("ci_first", []);
      await fill.finish();
      expect(await compared()).toEqual({ products: 1, only_products: 0, only_items: 1, different: 0 });

      expect(await fillItemProductMeasures(pool, { log: () => undefined })).toMatchObject({
        complete: true,
        written: 0,
        removed: 1,
      });
      expect(await itemRows()).toEqual([]);
      expect(await compared()).toEqual(level(0));
    });

    it("keeps a row without product rows that a publication fills while the removal waits for it", async () => {
      await addItems("ci_back");
      await write("ci_back", earlier("ci_back"));
      await writeAsThePreviousRelease("ci_back", []);

      const publication = await held((db) => apply(db, "ci_back", later("ci_back")));
      const removal = pool.query(removeItemProductMeasuresWithoutProductsSql);
      await waitsForLock("DELETE FROM catalog_item_product_measures");
      await publication.finish();

      expect((await removal).rowCount).toBe(0);
      expect(await itemRows()).toMatchObject([{ measures: [shared(later("ci_back")[0]!)], time: "published" }]);
      expect(await compared()).toEqual(level(1));
    });

    it("gives up a statement that waits longer than its time limit, and a bootstrap goes on", async () => {
      await addItems("ci_free", "ci_held");
      await writeAsThePreviousRelease("ci_free", earlier("ci_free"));
      await writeAsThePreviousRelease("ci_held", earlier("ci_held"));
      const timeoutBefore = (await pool.query("SHOW statement_timeout")).rows;

      const publication = await held((db) => apply(db, "ci_held", later("ci_held")));
      const options = { batchSize: 1, statementTimeoutMs: 250 };
      await expect(fillItemProductMeasures(pool, { ...options, log: () => undefined })).rejects.toMatchObject({
        code: "57014",
      });
      // What the batch before wrote stays.
      expect((await itemRows()).map((row) => row.catalog_item_id)).toEqual(["ci_free"]);

      const lines: ItemProductMeasuresFillLine[] = [];
      expect(await fillItemProductMeasuresAtBootstrap(pool, { ...options, log: (line) => lines.push(line) })).toBe(
        null,
      );
      expect(lines).toMatchObject([
        { type: "catalog.item-product-measures-fill.failed", step: "batch", code: "57014" },
      ]);
      await publication.finish();

      // The time limit ended with each statement's transaction.
      const sessions = await Promise.all(Array.from({ length: 4 }, () => pool.query("SHOW statement_timeout")));
      expect(sessions.map((session) => session.rows)).toEqual(Array.from({ length: 4 }, () => timeoutBefore));
      expect(await fillItemProductMeasuresAtBootstrap(pool, { ...options, log: () => undefined })).toMatchObject({
        complete: true,
        written: 0,
      });
      expect(await compared()).toEqual(level(2));
    });

    it("says that the removal is the step that failed, when the batches had ended", async () => {
      await addItems("ci_back");
      await write("ci_back", earlier("ci_back"));
      await writeAsThePreviousRelease("ci_back", []);

      // No item is behind, and the one row without product rows is held by a publication.
      const publication = await held((db) => apply(db, "ci_back", later("ci_back")));
      const lines: ItemProductMeasuresFillLine[] = [];
      expect(
        await fillItemProductMeasuresAtBootstrap(pool, { statementTimeoutMs: 250, log: (line) => lines.push(line) }),
      ).toBe(null);
      expect(lines).toMatchObject([
        { type: "catalog.item-product-measures-fill.failed", step: "removal", code: "57014" },
      ]);
      await publication.finish();
      expect(await compared()).toEqual(level(1));
    });
  });

  it("asks the product rows' index once for an item, at the end of a fill of thirty thousand items", async () => {
    // As many items as a production catalog has, with ten Products each and an item row level with them, and
    // three item rows whose item has no product row.
    const item = `'ci_' || lpad(n::text, 5, '0')`;
    await pool.query(`INSERT INTO catalog_items (catalog_item_id) SELECT ${item} FROM generate_series(1, 30003) AS n`);
    await pool.query(
      `INSERT INTO catalog_resolved_product_measures (product_id, catalog_item_id, measure_snapshot, updated_at)
       SELECT ${item} || '::form:' || choice, ${item}, jsonb_build_object('unitWeightOunces', choice), '2026-01-01Z'
       FROM generate_series(1, 30000) AS n, generate_series(1, 10) AS choice`,
    );
    await pool.query(
      `INSERT INTO catalog_item_product_measures (catalog_item_id, measures, products, updated_at)
       SELECT ${item}, '[]'::jsonb, '{}'::jsonb, '2026-01-01Z' FROM generate_series(1, 30003) AS n`,
    );
    // As a table that has been there for a while: its statistics and its map of pages every transaction sees.
    for (const table of ["catalog_items", "catalog_resolved_product_measures", "catalog_item_product_measures"])
      await pool.query(`VACUUM (ANALYZE) ${table}`);

    const scansOfProductRows = async (sql: string, values: readonly unknown[]) => {
      const { rows } = await pool.query<{ "QUERY PLAN": readonly [{ Plan: PlanNode }] }>(
        `EXPLAIN (FORMAT JSON) ${sql}`,
        values as unknown[],
      );
      return nodes(rows[0]!["QUERY PLAN"][0].Plan)
        .filter((node) => node["Relation Name"] === "catalog_resolved_product_measures")
        .map((node) => [node["Node Type"], node["Index Name"]]);
    };
    const oneEntry = ["Index Only Scan", "catalog_resolved_product_measures_item_idx"];
    // The removal reads no product row: for each item row, one entry of the index and no page of the table.
    expect(await scansOfProductRows(removeItemProductMeasuresWithoutProductsSql, [])).toEqual([oneEntry]);
    // A batch looks for each item's newest product row in the same way, and reads the rows of the items it fills.
    const ofBatch = await scansOfProductRows(fillItemProductMeasuresBatchSql, ["", 100]);
    expect(ofBatch).toContainEqual(oneEntry);
    expect(ofBatch.map(([type]) => type)).not.toContain("Seq Scan");

    expect(await fillItemProductMeasures(pool, { log: () => undefined })).toMatchObject({
      complete: true,
      written: 0,
      removed: 3,
    });
    expect((await pool.query("SELECT count(*)::int AS rows FROM catalog_item_product_measures")).rows).toEqual([
      { rows: 30000 },
    ]);
  }, 120_000);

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
    expect((await itemRows()).map((row) => [row.catalog_item_id, row.time])).toEqual([
      ["ci_back_1", "filled"],
      ["ci_back_3", "published"],
      ["ci_back_4", "filled"],
    ]);
  });
});

type PlanNode = Readonly<{
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: readonly PlanNode[];
}>;

function nodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(nodes)];
}
