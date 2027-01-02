import { catalogSeedIds } from "@chase-sets/catalog-seed";
import {
  loadRepresentativeCatalogUsageCandidates,
  loadRepresentativeCatalogUsageCandidatesByIds,
  prepareRepresentativeCatalogUsageCandidates,
} from "@chase-sets/catalog-seed";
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
import { createProductMeasureRuntime } from "../api/runtime";
import { readChannelPickProducts } from "./pick-products";
import { keepsMeasureCoverage, listResolvedProductMeasuresByProductIds } from "./queries";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for Product Measure database tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const resolvedType = "catalog.catalog-item.product-measures-resolved";

type Read =
  | "measures by product"
  | "pick by product"
  | "pick by SKU"
  | "measured items"
  | "measured items by id"
  | "unmeasured items";

/** Which of the reads a statement on the item rows is. */
function readOf(sql: string): Read | null {
  if (!sql.includes("catalog_item_product_measures")) return null;
  if (sql.includes("split_part(requested.product_id")) return "measures by product";
  if (sql.includes("catalog_external_product_references")) return "pick by SKU";
  if (sql.includes('AS "evidenceVersion"')) return "pick by product";
  if (sql.includes("NOT EXISTS")) return "unmeasured items";
  if (sql.includes("array_position($1::text[], item.catalog_item_id)")) return "measured items by id";
  if (sql.includes("product_measure_snapshots")) return "measured items";
  throw new Error("A statement reads the item rows and is none of the reads this test knows.");
}

type Statement = Readonly<{ read: Read; sql: string; values: readonly unknown[]; rows: number }>;

/** A connection that lists the statements on the item rows. */
function listing(db: PgQueryable) {
  const statements: Statement[] = [];
  const listed = {
    query: async (sql: string, values?: readonly unknown[]) => {
      const result = await db.query(sql, values as unknown[]);
      const read = readOf(sql);
      if (read) statements.push({ read, sql, values: values ?? [], rows: result.rows.length });
      return result;
    },
  };
  return { db: listed as unknown as PgQueryable, statements };
}

type Product = Readonly<Record<string, unknown>>;

const dimensions = { condition: "dim_condition", finish: "dim_finish", form: "dim_form" } as const;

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

const idOf = (one: Product) => String(one.productId);

// The Products of each item, as its publication names them.
const card = [
  product("ci_card", { [dimensions.condition]: "opt_nm", [dimensions.finish]: "opt_foil" }),
  product("ci_card", { [dimensions.condition]: "opt_lp", [dimensions.finish]: "opt_foil" }, { unitWeightOunces: 0.07 }),
  product("ci_card", { [dimensions.condition]: "opt_nm", [dimensions.finish]: "-" }),
  product("ci_card", { [dimensions.condition]: "opt_blank", [dimensions.finish]: "-" }),
];
const plain = [product("ci_plain", {})];
const sealed = [product("ci_sealed", { [dimensions.form]: "opt_box" }, { measureVersion: "box:v1" })];
const twice = [
  product("ci_twice", { [dimensions.condition]: "opt_nm" }, { unitWeightOunces: 1 }),
  product("ci_twice", { [dimensions.condition]: "opt_nm" }, { unitWeightOunces: 2 }),
  product("ci_twice", { [dimensions.condition]: "opt_lp" }, { unitWeightOunces: 2 }),
];
const draft = [product("ci_draft", { [dimensions.condition]: "opt_nm" })];
const emptied = [product("ci_emptied", { [dimensions.condition]: "opt_nm" })];
const kept = [
  product("ci_kept", { [dimensions.condition]: "opt_nm" }),
  product("ci_kept", { [dimensions.condition]: "opt_lp" }),
  product("ci_kept", { [dimensions.condition]: "opt_blank" }),
];
const items = ["ci_card", "ci_plain", "ci_sealed", "ci_twice", "ci_draft", "ci_emptied", "ci_kept", "ci_none"];

describeDb("the reads of a Catalog Item's Product Measures, from its one row", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["catalog"], "catalog_item_measure_reads");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createPgPool(urls.catalog, { max: 4 });
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ catalog: pool });
    await pool.query(composeModuleSchemaSql(catalogModule));
    await seed();
  });

  afterAll(async () => closeMultiContextTestPools({ catalog: pool }));

  it("requires a size for every previously covered form, not just one profile on the destination", async () => {
    const add = (key: string, blueprint: string | null, form: string, categories: string[] = []) =>
      pool.query(
        `INSERT INTO catalog_product_measure_profiles
          (profile_id, key, name, match_blueprint_id, match_selected_options, match_category_ids, measure_snapshot)
         VALUES ($1, $1, $1, $2, $3, $4, '{}')`,
        [key, blueprint, JSON.stringify([{ dimensionId: "form", optionId: form }]), JSON.stringify(categories)],
      );
    const covered = () => keepsMeasureCoverage(pool, "ordinary", "promo");
    await expect(covered()).resolves.toBe(true);
    await add("raw", "ordinary", "raw");
    await add("graded", "ordinary", "graded", ["cards"]);
    await expect(covered()).resolves.toBe(false);
    await add("raw_promo", "promo", "raw");
    await add("graded_narrow", "promo", "graded", ["cards", "one-set"]);
    await expect(covered()).resolves.toBe(false);
    await add("all_slabs", null, "graded");
    await expect(covered()).resolves.toBe(true);
    await pool.query("UPDATE catalog_product_measure_profiles SET status = 'archived' WHERE profile_id='all_slabs'");
    await expect(covered()).resolves.toBe(false);
  });

  /** One fact as the projection applies it. */
  async function publish(item: string, products: readonly Product[]) {
    const runtime = createProductMeasureRuntime({
      db: pool,
      eventStore: createPostgresEventStore({ pool }),
      checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => undefined },
    });
    const handler = runtime.projectors[0]!.handlers[resolvedType]!;
    await withPgTransaction(pool, (db) =>
      handler(
        {
          streamId: `catalog.product-measures-${item}`,
          streamVersion: 1,
          eventType: resolvedType,
          data: { catalogItemId: item, products },
        } as never,
        { db },
      ),
    );
  }

  async function seed() {
    for (const [dimensionId, key, options] of [
      [dimensions.condition, "condition", { opt_nm: "Near Mint", opt_lp: "Lightly Played", opt_blank: " " }],
      [dimensions.finish, "finish", { opt_foil: "Foil" }],
      [dimensions.form, "form", { opt_box: "Booster Box" }],
    ] as const) {
      await pool.query("INSERT INTO catalog_dimensions (dimension_id, key, name) VALUES ($1, $2, $2)", [
        dimensionId,
        key,
      ]);
      for (const [optionId, label] of Object.entries(options))
        await pool.query(
          "INSERT INTO catalog_dimension_options (option_id, dimension_id, code, label) VALUES ($1, $2, $3, $4)",
          [optionId, dimensionId, optionId.replace("opt_nm", "near-mint"), label],
        );
    }
    for (const [place, item] of items.entries())
      await pool.query(
        `INSERT INTO catalog_items (
           catalog_item_id, language_code, title, status, field_values, image_urls, updated_at
         ) VALUES ($1, $2, $1, $3, $4::jsonb, $5::jsonb, now() - make_interval(mins => $6))`,
        [
          item,
          place % 2 ? "ja" : "en",
          item === "ci_draft" ? "draft" : "active",
          JSON.stringify([
            { fieldId: catalogSeedIds.fields.cardVariant, value: place % 3 ? ` Holofoil ${place} ` : "" },
          ]),
          JSON.stringify(place % 2 ? [`https://assets.chasesets.com/${item}.jpg`] : []),
          place,
        ],
      );

    await publish("ci_card", card);
    await publish("ci_plain", plain);
    await publish("ci_sealed", sealed);
    await publish("ci_twice", twice);
    await publish("ci_draft", draft);
    // Rows no release writes now: a measure that is missing, and one that is no object.
    await pool.query(
      `INSERT INTO catalog_item_product_measures (catalog_item_id, measures, products)
       VALUES ('ci_kept', jsonb_build_array($1::jsonb - 'productId' - 'selectedOptions', NULL, 7), $2::jsonb)`,
      [
        JSON.stringify(kept[0]),
        JSON.stringify(Object.fromEntries(kept.map((one, place) => [idOf(one), [place, one.selectedOptions]]))),
      ],
    );
    // A row that a publication emptied.
    await publish("ci_emptied", emptied);
    await publish("ci_emptied", []);

    // What a channel's SKU names: the same options as a Product, options no Product has, and another item's.
    for (const [sku, item, selectedOptions] of [
      ["1001", "ci_card", card[0]!.selectedOptions],
      ["1002", "ci_card", [...(card[1]!.selectedOptions as unknown[])].reverse()],
      ["1003", "ci_card", card[2]!.selectedOptions],
      ["1004", "ci_card", [{ dimensionId: dimensions.condition, optionId: "opt_lp" }]],
      ["1005", "ci_card", card[3]!.selectedOptions],
      ["2001", "ci_sealed", sealed[0]!.selectedOptions],
      ["3001", "ci_emptied", emptied[0]!.selectedOptions],
      ["4001", "ci_kept", kept[1]!.selectedOptions],
      ["5001", "ci_twice", twice[0]!.selectedOptions],
    ] as const)
      await pool.query(
        `INSERT INTO catalog_external_product_references (provider_key, external_key, catalog_item_id, selected_options)
         VALUES ('tcgplayer', $1, $2, $3::jsonb)`,
        [`sku:${sku}`, item, JSON.stringify(selectedOptions)],
      );
    // One observation that says what SKU 1001 is, so that read has its evidence.
    await pool.query(
      `INSERT INTO catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
       VALUES ('tcgplayer', 'product:77', 'ci_card')`,
    );
    await pool.query(
      `INSERT INTO catalog_source_observations (
         observation_id, provider_key, external_key, source_url, language_code, source_record_hash, observed_at,
         source_profile_key, source_profile_version, source_mapping_fingerprint, normalized, source_payload, status,
         promoted_catalog_item_id
       ) VALUES (
         'obs_1', 'tcgplayer', 'product:77', 'https://example.test/', 'en', 'hash-1', now(), 'reads', '1', 'reads',
         '{}'::jsonb, $1::jsonb, 'promoted', 'ci_card'
       )`,
      [
        JSON.stringify({
          productId: 77,
          skus: [{ sku: "1001", condition: " Near Mint", variant: " Holofoil ", language: "English" }],
        }),
      ],
    );
  }

  const everyProduct = [...card, ...plain, ...sealed, ...twice, ...draft, ...emptied, ...kept];

  it("gives each Product's measure by its id", async () => {
    const { db, statements } = listing(pool);
    const asked = [
      ...everyProduct.map(idOf),
      idOf(card[0]!),
      "ci_card::dim_condition:opt_unknown",
      "ci_none::",
      "ci_nowhere::dim_condition:opt_nm",
      "no separator",
      "",
      "::",
    ];
    const rows = await listResolvedProductMeasuresByProductIds(db, asked);
    expect(statements.map(({ read }) => read)).toEqual(["measures by product"]);

    const measures = new Map(rows.map((row) => [row.product_id, row.measure_snapshot]));
    expect(rows).toHaveLength(measures.size);
    expect([...measures.keys()].sort()).toEqual(
      [...new Set([...card, ...plain, ...sealed, ...twice, ...draft, ...kept].map(idOf))].sort(),
    );
    expect(measures.get(idOf(card[1]!))).toEqual(card[1]);
    expect(measures.get(idOf(plain[0]!))).toEqual(plain[0]);
    // A Product named twice has its later measure.
    expect(measures.get(idOf(twice[0]!))).toEqual(twice[1]);
    expect(measures.get(idOf(kept[1]!))).toBeNull();
    expect(measures.get(idOf(kept[2]!))).toBe(7);

    // One Product at a time has the same answer.
    for (const id of asked)
      expect(await listResolvedProductMeasuresByProductIds(db, [id])).toEqual(
        measures.has(id) ? [{ product_id: id, measure_snapshot: measures.get(id) }] : [],
      );
    expect(statements).toHaveLength(1 + asked.length);
    expect(await listResolvedProductMeasuresByProductIds(db, [])).toEqual([]);
  });

  it("reads an emptied row, and a row with no Products, as an item without measures", async () => {
    expect(
      (
        await pool.query("SELECT measures, products FROM catalog_item_product_measures WHERE catalog_item_id = $1", [
          "ci_emptied",
        ])
      ).rows,
    ).toEqual([{ measures: [], products: {} }]);
    // A row nothing of this release writes: Products gone and a measure left behind.
    await pool.query(
      `INSERT INTO catalog_item_product_measures (catalog_item_id, measures, products)
       VALUES ('ci_none', '[{"measureVersion":"left"}]'::jsonb, '{}'::jsonb)`,
    );
    const { db, statements } = listing(pool);

    expect(await listResolvedProductMeasuresByProductIds(db, [idOf(emptied[0]!), "ci_none::"])).toEqual([]);
    const picks = await readChannelPickProducts(db, [
      { providerKey: "ebay", sku: "a", catalogItemId: "ci_emptied", productId: idOf(emptied[0]!) },
      { providerKey: "tcgplayer", sku: "3001", catalogItemId: "ci_emptied", productId: idOf(emptied[0]!) },
      { providerKey: "ebay", sku: "b", catalogItemId: "ci_none", productId: "ci_none::" },
    ]);
    expect(picks).toEqual([]);
    const measured = await loadRepresentativeCatalogUsageCandidatesByIds(db, ["ci_emptied", "ci_none", "ci_plain"]);
    expect(measured.map(({ catalogItemId }) => catalogItemId)).toEqual(["ci_plain"]);
    const unmeasured: string[] = [];
    await prepareRepresentativeCatalogUsageCandidates({
      db,
      productMeasures: { resolveCatalogItemMeasures: async (item) => void unmeasured.push(item) },
    });
    expect(unmeasured).toEqual(["ci_emptied", "ci_none"]);
    expect(statements.map(({ read }) => read)).toEqual([
      "measures by product",
      "pick by SKU",
      "pick by product",
      "measured items by id",
      "unmeasured items",
      "measured items",
    ]);
  });

  it("reads an item whose measures are all JSON null as unmeasured", async () => {
    // Nothing writes a JSON null: a Product's measure is an object.
    const nulls = [
      product("ci_none", { [dimensions.condition]: "opt_nm" }),
      product("ci_none", { [dimensions.condition]: "opt_lp" }),
    ];
    await pool.query(
      `INSERT INTO catalog_item_product_measures (catalog_item_id, measures, products)
       VALUES ('ci_none', '[null]'::jsonb, $1::jsonb)`,
      [JSON.stringify(Object.fromEntries(nulls.map((one) => [idOf(one), [0, one.selectedOptions]])))],
    );
    // By its id each Product is there without a measure.
    const ids = nulls.map(idOf).sort();
    const rows = await listResolvedProductMeasuresByProductIds(pool, ids);
    expect([...rows].sort((left, right) => (left.product_id < right.product_id ? -1 : 1))).toEqual(
      ids.map((product_id) => ({ product_id, measure_snapshot: null })),
    );

    // The item has no measure, so the seed resolves its measures again.
    expect(await loadRepresentativeCatalogUsageCandidatesByIds(pool, ["ci_none"])).toEqual([]);
    const unmeasured: string[] = [];
    await prepareRepresentativeCatalogUsageCandidates({
      db: pool,
      productMeasures: { resolveCatalogItemMeasures: async (item) => void unmeasured.push(item) },
    });
    expect(unmeasured).toEqual(["ci_emptied", "ci_none"]);
  });

  it("names the original wrapper and the printing on a pick, but not the Form of a loose card", async () => {
    const wrapped = catalogSeedIds.dimensions.form.optionIds.wrapped;
    const label = "Sealed in original wrapper";
    await pool.query(
      "INSERT INTO catalog_dimension_options (option_id, dimension_id, code, label) VALUES ($1, $2, 'original-wrapper', $3)",
      [wrapped, dimensions.form, label],
    );
    const promo = product("ci_none", { [dimensions.form]: wrapped, [dimensions.condition]: "-" });
    await publish("ci_none", [promo]);
    const picks = await readChannelPickProducts(pool, [
      { providerKey: "chase-sets", sku: "", catalogItemId: "ci_none", productId: idOf(promo) },
      { providerKey: "chase-sets", sku: "", catalogItemId: "ci_card", productId: idOf(card[0]!) },
    ]);
    expect(picks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ condition: label, printing: "Holofoil 7" }),
        expect.objectContaining({ condition: "Near Mint Foil" }),
      ]),
    );
  });

  it("picks a Product of an item, and a channel's SKU of it", async () => {
    const { db, statements } = listing(pool);
    const asked = everyProduct.flatMap((one, place) => [
      // Another channel sells the Product itself.
      { providerKey: "ebay", sku: `e${place}`, catalogItemId: String(one.catalogItemId), productId: idOf(one) },
      // The Product under an item that is not its own.
      { providerKey: "ebay", sku: `w${place}`, catalogItemId: "ci_plain", productId: idOf(one) },
    ]);
    const skus = [
      ["1001", "ci_card", card[0]],
      ["1002", "ci_card", card[1]],
      ["1003", "ci_card", card[2]],
      ["1003", "ci_card", card[0]],
      ["1004", "ci_card", card[1]],
      ["1005", "ci_card", card[3]],
      ["2001", "ci_sealed", sealed[0]],
      ["3001", "ci_emptied", emptied[0]],
      ["4001", "ci_kept", kept[1]],
      ["5001", "ci_twice", twice[0]],
      ["1001", "ci_sealed", card[0]],
      ["9999", "ci_card", card[0]],
    ] as const;
    const picks = await readChannelPickProducts(db, [
      ...asked,
      { providerKey: "ebay", sku: "none", catalogItemId: "ci_none", productId: "ci_none::" },
      {
        providerKey: "ebay",
        sku: "unknown",
        catalogItemId: "ci_card",
        productId: "ci_card::dim_condition:opt_unknown",
      },
      ...skus.map(([sku, catalogItemId, one]) => ({
        providerKey: "tcgplayer",
        sku,
        catalogItemId,
        productId: idOf(one!),
      })),
    ]);
    expect(statements.map(({ read, rows }) => [read, rows])).toEqual([
      // SKUs 1001, 1002, 1003, 4001 and 5001 name the Product asked for, with a condition that has a label.
      ["pick by SKU", 5],
      // Every Product under its own item, except the emptied item's. Asked for under `ci_plain`, only its own.
      ["pick by product", everyProduct.length - emptied.length + plain.length],
    ]);

    // Each Product under its own item, with its options' labels except the form's; none for the emptied item.
    expect(
      everyProduct.map(
        (one, place) => picks.find((pick) => pick.sku === `e${place}` && pick.productId === idOf(one))?.condition,
      ),
    ).toEqual([
      ...["Near Mint Foil", "Lightly Played Foil", "Near Mint", " "],
      ...["", ""],
      ...["Near Mint", "Near Mint", "Lightly Played"],
      ...["Near Mint", undefined],
      ...["Near Mint", "Lightly Played", " "],
    ]);
    const of = (sku: string) => picks.find((pick) => pick.sku === sku);
    expect(of("1001")).toMatchObject({ condition: "Near Mint", printing: "Holofoil", language: "English" });
    expect(JSON.parse(of("1001")?.evidenceVersion ?? "null")).toEqual(["obs_1", "hash-1", "reads"]);
    expect(of("1002")).toMatchObject({ condition: "Lightly Played", printing: null, evidenceVersion: null });
    expect(of("e0")).toMatchObject({ condition: "Near Mint Foil", productId: idOf(card[0]!) });
    expect(of(`e${card.length}`)).toMatchObject({ condition: "", productId: idOf(plain[0]!) });
  });

  it("lists the measured items, with each Product's measure in the order of the Product ids", async () => {
    const { db, statements } = listing(pool);
    const listed = await loadRepresentativeCatalogUsageCandidates(db, { limit: 50 });
    // Fewer than there are: the newest measured items, and past a draft and an emptied row to the fifth.
    for (const limit of [1, 4, 5])
      expect(
        (await loadRepresentativeCatalogUsageCandidates(db, { limit })).map(({ catalogItemId }) => catalogItemId),
      ).toEqual(["ci_card", "ci_plain", "ci_sealed", "ci_twice", "ci_kept"].slice(0, limit));
    const byId = await loadRepresentativeCatalogUsageCandidatesByIds(db, [
      "ci_twice",
      "ci_none",
      "ci_draft",
      "ci_card",
      "ci_kept",
      "ci_emptied",
    ]);
    const unmeasured: string[] = [];
    await prepareRepresentativeCatalogUsageCandidates({
      db,
      productMeasures: { resolveCatalogItemMeasures: async (item) => void unmeasured.push(item) },
    });
    expect(statements.map(({ read }) => read)).toEqual([
      "measured items",
      "measured items",
      "measured items",
      "measured items",
      "measured items by id",
      "unmeasured items",
      "measured items",
    ]);

    expect(listed.map(({ catalogItemId }) => catalogItemId)).toEqual([
      "ci_card",
      "ci_plain",
      "ci_sealed",
      "ci_twice",
      "ci_kept",
    ]);
    expect(byId.map(({ catalogItemId }) => catalogItemId)).toEqual(["ci_twice", "ci_card", "ci_kept"]);
    expect(unmeasured).toEqual(["ci_emptied", "ci_none"]);
    const snapshots = new Map(byId.map((item) => [item.catalogItemId, item.productMeasureSnapshots]));
    expect(snapshots.get("ci_card")?.map(({ productId }) => productId)).toEqual(card.map(idOf).sort());
    expect(snapshots.get("ci_twice")).toEqual([twice[2], twice[1]]);
    expect(snapshots.get("ci_kept")).toEqual([kept[0]]);
  });

  it("finds an item's row by its key, whatever the number of items", async () => {
    // Items enough that reading every row costs more than looking two hundred up.
    await pool.query(
      `INSERT INTO catalog_items (catalog_item_id, status) SELECT 'ci_many_' || n, 'active' FROM generate_series(1, 30000) AS n`,
    );
    await pool.query(
      `INSERT INTO catalog_item_product_measures (catalog_item_id, measures, products)
       SELECT 'ci_many_' || n,
              jsonb_build_array(jsonb_build_object('measureVersion', 'card:v1', 'unitWeightOunces', n)),
              (SELECT jsonb_object_agg('ci_many_' || n || '::dim_condition:opt_' || choice,
                        jsonb_build_array(0, jsonb_build_array(jsonb_build_object(
                          'dimensionId', 'dim_condition', 'optionId', 'opt_' || choice))))
               FROM generate_series(1, 40) AS choice)
       FROM generate_series(1, 30000) AS n`,
    );
    await pool.query("ANALYZE catalog_item_product_measures, catalog_items, catalog_external_product_references");

    const { db, statements } = listing(pool);
    const lines = Array.from({ length: 20 }, (_, place) => ({
      providerKey: place % 2 ? "tcgplayer" : "ebay",
      sku: "1001",
      catalogItemId: place ? `ci_many_${place * 7}` : "ci_card",
      productId: place ? `ci_many_${place * 7}::dim_condition:opt_3` : idOf(card[0]!),
    }));
    await listResolvedProductMeasuresByProductIds(db, [lines[1]!.productId]);
    await listResolvedProductMeasuresByProductIds(
      db,
      lines.map(({ productId }) => productId),
    );
    // Two hundred Products of as many items, and two hundred of five items.
    await listResolvedProductMeasuresByProductIds(
      db,
      Array.from({ length: 200 }, (_, place) => `ci_many_${place + 1}::dim_condition:opt_3`),
    );
    await listResolvedProductMeasuresByProductIds(
      db,
      Array.from(
        { length: 200 },
        (_, place) => `ci_many_${3000 + Math.floor(place / 40)}::dim_condition:opt_${1 + (place % 40)}`,
      ),
    );
    await readChannelPickProducts(db, lines);
    await loadRepresentativeCatalogUsageCandidatesByIds(db, ["ci_card", "ci_many_9"]);
    expect(statements.map(({ read }) => read)).toEqual([
      "measures by product",
      "measures by product",
      "measures by product",
      "measures by product",
      "pick by SKU",
      "pick by product",
      "measured items by id",
    ]);

    for (const { read, sql, values } of statements) {
      const { rows } = await pool.query<{ "QUERY PLAN": readonly [{ Plan: PlanNode }] }>(
        `EXPLAIN (FORMAT JSON) ${sql}`,
        values as unknown[],
      );
      const scans = nodes(rows[0]!["QUERY PLAN"][0].Plan).filter(
        (node) => node["Relation Name"] === "catalog_item_product_measures",
      );
      expect(
        scans.map((node) => [node["Node Type"], node["Index Name"]]),
        read,
      ).toEqual([["Index Scan", "catalog_item_product_measures_pkey"]]);
    }
  });
});

type PlanNode = Readonly<{
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: readonly PlanNode[];
}>;

const nodes = (node: PlanNode): readonly PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];
