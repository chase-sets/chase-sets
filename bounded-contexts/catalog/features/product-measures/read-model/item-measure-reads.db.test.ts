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
import { compareItemProductMeasuresSql } from "./item-measures-compare.test-support";
import { readChannelPickProducts } from "./pick-products";
import { listResolvedProductMeasuresByProductIds } from "./queries";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for Product Measure database tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const resolvedType = "catalog.catalog-item.product-measures-resolved";

// Each read as it was while it read one row per Product, `catalog_resolved_product_measures`. Both tables are
// still written, so the statement each read runs now must answer exactly as its earlier one does.
const before = {
  measuresByProduct: `SELECT product_id, measure_snapshot FROM catalog_resolved_product_measures
     WHERE product_id = ANY($1::text[])`,
  pickByProduct: `SELECT requested.*,item.image_urls->>0 AS "imageUrl",coalesce(choice.label,'') AS condition,
       coalesce(btrim(variant.value),'') AS printing,item.language_code AS language,NULL::text AS "evidenceVersion"
     FROM jsonb_to_recordset($1::jsonb) AS requested("providerKey" text, sku text, "catalogItemId" text, "productId" text)
     JOIN catalog_resolved_product_measures product ON product.product_id=requested."productId"
       AND product.catalog_item_id=requested."catalogItemId"
     JOIN catalog_items item ON item.catalog_item_id=product.catalog_item_id
     LEFT JOIN LATERAL (
       SELECT string_agg(opt.label,' ' ORDER BY selection.position) AS label
       FROM jsonb_array_elements(product.selected_options) WITH ORDINALITY AS selection(value,position)
       JOIN catalog_dimensions dim ON dim.dimension_id=selection.value->>'dimensionId' AND dim.key<>'form'
       JOIN catalog_dimension_options opt ON opt.dimension_id=dim.dimension_id
         AND opt.option_id=selection.value->>'optionId'
     ) choice ON true
     LEFT JOIN LATERAL (
       SELECT field->>'value' AS value FROM jsonb_array_elements(item.field_values) AS field
       WHERE field->>'fieldId'=$2 LIMIT 1
     ) variant ON true`,
  pickBySku: `SELECT requested.*, item.image_urls->>0 AS "imageUrl", opt.label AS condition,
       CASE WHEN evidence.matches=1 THEN evidence.version END AS "evidenceVersion",
       CASE WHEN evidence.matches=1 THEN evidence.printing END AS printing,
       CASE WHEN evidence.matches=1 THEN evidence.language END AS language
     FROM jsonb_to_recordset($1::jsonb) AS requested("providerKey" text, sku text, "catalogItemId" text, "productId" text)
     JOIN catalog_external_product_references ref ON ref.provider_key=requested."providerKey"
       AND ref.external_key='sku:' || requested.sku AND ref.catalog_item_id=requested."catalogItemId"
     JOIN catalog_resolved_product_measures product ON product.product_id=requested."productId"
       AND product.catalog_item_id=ref.catalog_item_id
       AND product.selected_options @> ref.selected_options AND ref.selected_options @> product.selected_options
     JOIN catalog_items item ON item.catalog_item_id=product.catalog_item_id
     CROSS JOIN LATERAL jsonb_array_elements(product.selected_options) AS selection
     JOIN catalog_dimensions dim ON dim.dimension_id=selection->>'dimensionId'
     JOIN catalog_dimension_options opt ON opt.dimension_id=dim.dimension_id AND opt.option_id=selection->>'optionId'
     LEFT JOIN LATERAL (
       SELECT count(*) AS matches,
         max(jsonb_build_array(observation.observation_id, observation.source_record_hash,
           observation.source_mapping_fingerprint)::text) AS version,
         max(nullif(btrim(facts.sku->>'variant'),'')) FILTER (WHERE jsonb_typeof(facts.sku->'variant')='string') AS printing,
         max(nullif(btrim(facts.sku->>'language'),'')) FILTER (WHERE jsonb_typeof(facts.sku->'language')='string') AS language
       FROM catalog_external_catalog_item_references source
       JOIN catalog_source_observations observation ON observation.provider_key=source.provider_key
         AND observation.external_key=source.external_key AND observation.promoted_catalog_item_id=source.catalog_item_id
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(observation.source_payload->'skus')='array'
         THEN observation.source_payload->'skus' ELSE '[]'::jsonb END) AS facts(sku)
       WHERE source.catalog_item_id=product.catalog_item_id AND source.provider_key=ref.provider_key
         AND source.external_key='product:' || (observation.source_payload->>'productId')
         AND observation.status='promoted' AND facts.sku->>'sku'=requested.sku
         AND source.provider_key='tcgplayer'
         AND ($2::jsonb->>lower(btrim(facts.sku->>'condition')))=opt.code
     ) AS evidence ON true
     WHERE dim.key='condition' AND btrim(opt.label)<>''`,
  measuredItems: (where: string, order: string) => `SELECT
       item.catalog_item_id,
       item.language_code,
       item.title,
       item.subtitle,
       item.blueprint_id,
       item.status,
       COALESCE(
         jsonb_agg(measure.measure_snapshot ORDER BY measure.product_id)
           FILTER (WHERE measure.measure_snapshot IS NOT NULL),
         '[]'::jsonb
       ) AS product_measure_snapshots,
       item.updated_at
     FROM catalog_items item
     JOIN catalog_resolved_product_measures measure
       ON measure.catalog_item_id = item.catalog_item_id
      AND measure.measure_snapshot IS NOT NULL
     WHERE item.status = 'active'${where}
     GROUP BY
       item.catalog_item_id,
       item.language_code,
       item.title,
       item.subtitle,
       item.blueprint_id,
       item.status,
       item.updated_at
     ${order}`,
  unmeasuredItems: `SELECT item.catalog_item_id
     FROM catalog_items item
     WHERE item.status = 'active'
       AND NOT EXISTS (
         SELECT 1
         FROM catalog_resolved_product_measures measure
         WHERE measure.catalog_item_id = item.catalog_item_id
           AND measure.measure_snapshot IS NOT NULL
       )
     ORDER BY item.updated_at DESC, item.catalog_item_id ASC
     LIMIT $1`,
};

type Read = "measures by product" | "pick by product" | "pick by SKU" | "measured items" | "measured items by id";
type EveryRead = Read | "unmeasured items";

/** Which read a statement on the item rows is, its earlier statement, and whether the order of its rows counts. */
function earlier(sql: string): Readonly<{ read: EveryRead; sql: string; ordered: boolean }> | null {
  if (!sql.includes("catalog_item_product_measures")) return null;
  if (sql.includes("split_part(requested.product_id"))
    return { read: "measures by product", sql: before.measuresByProduct, ordered: false };
  if (sql.includes("catalog_external_product_references"))
    return { read: "pick by SKU", sql: before.pickBySku, ordered: false };
  if (sql.includes('AS "evidenceVersion"'))
    return { read: "pick by product", sql: before.pickByProduct, ordered: false };
  if (sql.includes("NOT EXISTS")) return { read: "unmeasured items", sql: before.unmeasuredItems, ordered: true };
  if (sql.includes("array_position($1::text[], item.catalog_item_id)"))
    return {
      read: "measured items by id",
      sql: before.measuredItems(
        "\n       AND item.catalog_item_id = ANY($1::text[])",
        "ORDER BY array_position($1::text[], item.catalog_item_id)",
      ),
      ordered: true,
    };
  if (sql.includes("product_measure_snapshots"))
    return {
      read: "measured items",
      sql: before.measuredItems("", "ORDER BY item.updated_at DESC, item.catalog_item_id ASC\n     LIMIT $1"),
      ordered: true,
    };
  throw new Error("A statement reads the item rows and is none of the reads this test knows.");
}

type Statement = Readonly<{ read: EveryRead; sql: string; values: readonly unknown[]; rows: number }>;

/**
 * A connection that asks each read's earlier statement with the same values as well, and refuses an answer that is
 * not the same rows. With `onlyListed` it lists the statements and asks nothing more.
 */
function compared(db: PgQueryable, onlyListed = false) {
  const statements: Statement[] = [];
  const shadow = {
    query: async (sql: string, values?: readonly unknown[]) => {
      const now = await db.query(sql, values as unknown[]);
      const was = earlier(sql);
      if (was && !onlyListed) {
        const then = await db.query(was.sql, values as unknown[]);
        const text = (rows: readonly unknown[]) => {
          const lines = rows.map((row) => JSON.stringify(sortedKeys(row)));
          return was.ordered ? lines : lines.sort();
        };
        expect(text(now.rows), was.read).toEqual(text(then.rows));
      }
      if (was) statements.push({ read: was.read, sql, values: values ?? [], rows: now.rows.length });
      return now;
    },
  };
  return { db: shadow as unknown as PgQueryable, statements };
}

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value instanceof Date) return value.toISOString();
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([key, entry]) => [key, sortedKeys(entry)]),
  );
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

  /** One fact as the projection applies it: both tables in one transaction. */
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
      `INSERT INTO catalog_resolved_product_measures (product_id, catalog_item_id, selected_options, measure_snapshot)
       VALUES ($1, 'ci_kept', $2::jsonb, $3::jsonb), ($4, 'ci_kept', $5::jsonb, NULL), ($6, 'ci_kept', $7::jsonb, '7'::jsonb)`,
      [
        idOf(kept[0]!),
        JSON.stringify(kept[0]!.selectedOptions),
        JSON.stringify(kept[0]),
        idOf(kept[1]!),
        JSON.stringify(kept[1]!.selectedOptions),
        idOf(kept[2]!),
        JSON.stringify(kept[2]!.selectedOptions),
      ],
    );
    await pool.query(
      `INSERT INTO catalog_item_product_measures (catalog_item_id, measures, products)
       VALUES ('ci_kept', jsonb_build_array($1::jsonb - 'productId' - 'selectedOptions', NULL, 7), $2::jsonb)`,
      [
        JSON.stringify(kept[0]),
        JSON.stringify(Object.fromEntries(kept.map((one, place) => [idOf(one), [place, one.selectedOptions]]))),
      ],
    );
    expect((await pool.query(compareItemProductMeasuresSql)).rows).toEqual([
      // The two kept measures that are no object are put together as an array by that comparison alone.
      { products: 12, only_products: 0, only_items: 0, different: 2 },
    ]);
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

  it("gives each Product's measure by its id as the product rows do", async () => {
    const { db, statements } = compared(pool);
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

    // One Product at a time, each as the product rows have it.
    for (const id of asked) await listResolvedProductMeasuresByProductIds(db, [id]);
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
    const { db, statements } = compared(pool);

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

  it("reads an item whose measures are all JSON null as unmeasured, where the product rows called it measured", async () => {
    // Nothing writes a JSON null: a Product's measure is an object, or the Product has none and the column is SQL
    // null. Here alone the two forms part ways, so the comparison that gates the release refuses a database that
    // holds a JSON null or a measure that is no object, in either table.
    const nulls = [
      product("ci_none", { [dimensions.condition]: "opt_nm" }),
      product("ci_none", { [dimensions.condition]: "opt_lp" }),
    ];
    for (const one of nulls)
      await pool.query(
        `INSERT INTO catalog_resolved_product_measures (product_id, catalog_item_id, selected_options, measure_snapshot)
         VALUES ($1, 'ci_none', $2::jsonb, 'null'::jsonb)`,
        [idOf(one), JSON.stringify(one.selectedOptions)],
      );
    await pool.query(
      `INSERT INTO catalog_item_product_measures (catalog_item_id, measures, products)
       VALUES ('ci_none', '[null]'::jsonb, $1::jsonb)`,
      [JSON.stringify(Object.fromEntries(nulls.map((one) => [idOf(one), [0, one.selectedOptions]])))],
    );
    const { db } = compared(pool, true);
    const ids = nulls.map(idOf).sort();
    const unmeasuredNow = async () => {
      const found: string[] = [];
      await prepareRepresentativeCatalogUsageCandidates({
        db,
        productMeasures: { resolveCatalogItemMeasures: async (item) => void found.push(item) },
      });
      return found;
    };

    // By its id each Product is there without a measure, in both forms.
    const none = ids.map((product_id) => ({ product_id, measure_snapshot: null }));
    const byProduct = (rows: readonly { product_id: string }[]) =>
      [...rows].sort((left, right) => (left.product_id < right.product_id ? -1 : 1));
    expect(byProduct(await listResolvedProductMeasuresByProductIds(db, ids))).toEqual(none);
    expect(byProduct((await pool.query<{ product_id: string }>(before.measuresByProduct, [ids])).rows)).toEqual(none);

    // The item rows: no measure, so the item is unmeasured and the seed resolves its measures again.
    expect(await loadRepresentativeCatalogUsageCandidatesByIds(db, ["ci_none"])).toEqual([]);
    expect(await unmeasuredNow()).toEqual(["ci_emptied", "ci_none"]);

    // The product rows: a measured item whose measures are two nulls.
    const then = await pool.query(
      before.measuredItems(
        "\n       AND item.catalog_item_id = ANY($1::text[])",
        "ORDER BY array_position($1::text[], item.catalog_item_id)",
      ),
      [["ci_none"]],
    );
    expect(then.rows.map((row) => [row.catalog_item_id, row.product_measure_snapshots])).toEqual([
      ["ci_none", [null, null]],
    ]);
    expect((await pool.query(before.unmeasuredItems, [50])).rows).toEqual([{ catalog_item_id: "ci_emptied" }]);
  });

  it("picks a Product of an item, and a channel's SKU of it, as the product rows do", async () => {
    const { db, statements } = compared(pool);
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

    const of = (sku: string) => picks.find((pick) => pick.sku === sku);
    expect(of("1001")).toMatchObject({ condition: "Near Mint", printing: "Holofoil", language: "English" });
    expect(JSON.parse(of("1001")?.evidenceVersion ?? "null")).toEqual(["obs_1", "hash-1", "reads"]);
    expect(of("1002")).toMatchObject({ condition: "Lightly Played", printing: null, evidenceVersion: null });
    expect(of("e0")).toMatchObject({ condition: "Near Mint Foil", productId: idOf(card[0]!) });
    expect(of(`e${card.length}`)).toMatchObject({ condition: "", productId: idOf(plain[0]!) });
  });

  it("lists the measured items, with each Product's measure in the order of the Product ids", async () => {
    const { db, statements } = compared(pool);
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

    // The many items have no product rows, so here the statements are only listed.
    const { db, statements } = compared(pool, true);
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
