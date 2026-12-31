import type { PgQueryable } from "@chase-sets/event-core-postgres";

/**
 * Brings `catalog_item_product_measures` level with `catalog_resolved_product_measures`, which every reader
 * still uses and which a worker of the release before this table writes alone.
 *
 * It takes the items in order of their id, a batch in each statement, and each statement commits on its own, so no
 * transaction or lock outlives a batch and the product rows are only read. An item is written when it has no item
 * row or when its newest product row is later than its item row; an item row takes the time of the newest product
 * row it was built from. A level item costs one index entry per product, so a run that is stopped, or repeated at
 * the next bootstrap, goes on from what is left. An item row that a concurrent writer made later is kept.
 */
export const itemProductMeasuresFillBatchSize = 500;

/** One batch: the next `$2` items after item id `$1` that have product rows. */
export const fillItemProductMeasuresBatchSql = `WITH batch AS (
  SELECT product.catalog_item_id, max(product.updated_at) AS written_at
  FROM catalog_resolved_product_measures AS product
  WHERE product.catalog_item_id > $1
  GROUP BY product.catalog_item_id
  ORDER BY product.catalog_item_id
  LIMIT $2
), behind AS (
  SELECT batch.catalog_item_id, batch.written_at
  FROM batch
  LEFT JOIN catalog_item_product_measures AS kept ON kept.catalog_item_id = batch.catalog_item_id
  WHERE kept.catalog_item_id IS NULL OR kept.updated_at < batch.written_at
), written AS (
  INSERT INTO catalog_item_product_measures (catalog_item_id, measures, products, updated_at)
  SELECT behind.catalog_item_id, built.measures, built.products, behind.written_at
  FROM behind
  CROSS JOIN LATERAL (
    SELECT jsonb_agg(numbered.shared ORDER BY numbered.measure_no) FILTER (WHERE numbered.first_of_measure) AS measures,
           jsonb_object_agg(numbered.product_id, jsonb_build_array(numbered.measure_no, numbered.selected_options)) AS products
    FROM (
      SELECT named.product_id,
             named.selected_options,
             named.shared,
             dense_rank() OVER (ORDER BY named.shared) - 1 AS measure_no,
             row_number() OVER (PARTITION BY named.shared ORDER BY named.product_id) = 1 AS first_of_measure
      FROM (
        SELECT product.product_id,
               product.selected_options,
               CASE WHEN jsonb_typeof(product.measure_snapshot) = 'object'
                    THEN product.measure_snapshot - 'productId' - 'selectedOptions'
                    ELSE COALESCE(product.measure_snapshot, 'null'::jsonb)
               END AS shared
        FROM catalog_resolved_product_measures AS product
        WHERE product.catalog_item_id = behind.catalog_item_id
      ) AS named
    ) AS numbered
  ) AS built
  WHERE built.products IS NOT NULL
  ON CONFLICT (catalog_item_id) DO UPDATE SET
    measures = EXCLUDED.measures,
    products = EXCLUDED.products,
    updated_at = EXCLUDED.updated_at
  WHERE catalog_item_product_measures.updated_at < EXCLUDED.updated_at
  RETURNING 1
)
SELECT (SELECT count(*) FROM batch)::int AS items,
       (SELECT max(batch.catalog_item_id) FROM batch) AS last_item_id,
       (SELECT count(*) FROM written)::int AS written`;

/** The item rows whose item has no product row left. */
export const removeItemProductMeasuresWithoutProductsSql = `DELETE FROM catalog_item_product_measures AS kept
WHERE NOT EXISTS (
  SELECT FROM catalog_resolved_product_measures AS product
  WHERE product.catalog_item_id = kept.catalog_item_id
)`;

/**
 * Every product of both tables side by side, each product of an item row put together again from its measure, id
 * and selected options. Level tables give `only_products`, `only_items` and `different` of zero.
 */
export const compareItemProductMeasuresSql = `SELECT count(*)::int AS products,
       count(*) FILTER (WHERE rebuilt.product_id IS NULL)::int AS only_products,
       count(*) FILTER (WHERE product.product_id IS NULL)::int AS only_items,
       count(*) FILTER (
         WHERE product.product_id IS NOT NULL
           AND rebuilt.product_id IS NOT NULL
           AND (product.catalog_item_id, product.selected_options, product.measure_snapshot)
             IS DISTINCT FROM (rebuilt.catalog_item_id, rebuilt.selected_options, rebuilt.measure_snapshot)
       )::int AS different
FROM catalog_resolved_product_measures AS product
FULL JOIN (
  SELECT kept.catalog_item_id,
         listed.key AS product_id,
         listed.value -> 1 AS selected_options,
         (kept.measures -> (listed.value ->> 0)::int)
           || jsonb_build_object('productId', listed.key, 'selectedOptions', listed.value -> 1) AS measure_snapshot
  FROM catalog_item_product_measures AS kept
  CROSS JOIN LATERAL jsonb_each(kept.products) AS listed
) AS rebuilt ON rebuilt.product_id = product.product_id`;

export type ItemProductMeasuresFillLine = Readonly<
  {
    type: "catalog.item-product-measures-fill.batch" | "catalog.item-product-measures-fill.complete";
    batchSize: number;
    batches: number;
    items: number;
    written: number;
    elapsedMs: number;
  } & ({ lastItemId: string; batchMs: number } | { removed: number })
>;

export type ItemProductMeasuresFillSummary = Readonly<{
  batches: number;
  items: number;
  written: number;
  removed: number;
  elapsedMs: number;
}>;

/**
 * Runs the fill to the end and reports it. `log` receives a line for each batch that wrote an item and one when the
 * fill is complete; by default they go to the process log as JSON.
 */
export async function fillItemProductMeasures(
  db: PgQueryable,
  options: Readonly<{
    batchSize?: number;
    signal?: AbortSignal;
    log?: (line: ItemProductMeasuresFillLine) => void;
  }> = {},
): Promise<ItemProductMeasuresFillSummary> {
  const batchSize = options.batchSize ?? itemProductMeasuresFillBatchSize;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new Error("The Product Measure fill needs a batch of at least one item.");
  }
  const log = options.log ?? ((line: ItemProductMeasuresFillLine) => console.log(JSON.stringify(line)));
  const started = performance.now();
  const elapsedMs = (since: number) => Math.round(performance.now() - since);
  let afterItemId = "";
  let batches = 0;
  let items = 0;
  let written = 0;

  for (;;) {
    options.signal?.throwIfAborted();
    const batchStarted = performance.now();
    const result = await db.query<{ items: number; last_item_id: string | null; written: number }>(
      fillItemProductMeasuresBatchSql,
      [afterItemId, batchSize],
    );
    const batch = result.rows[0];
    if (!batch || batch.last_item_id === null) {
      break;
    }
    batches += 1;
    items += batch.items;
    written += batch.written;
    afterItemId = batch.last_item_id;
    if (batch.written > 0) {
      log({
        type: "catalog.item-product-measures-fill.batch",
        batchSize,
        batches,
        items,
        written,
        lastItemId: afterItemId,
        batchMs: elapsedMs(batchStarted),
        elapsedMs: elapsedMs(started),
      });
    }
    if (batch.items < batchSize) {
      break;
    }
  }

  options.signal?.throwIfAborted();
  const removed = (await db.query(removeItemProductMeasuresWithoutProductsSql)).rowCount ?? 0;
  const summary = { batches, items, written, removed, elapsedMs: elapsedMs(started) };
  log({ type: "catalog.item-product-measures-fill.complete", batchSize, ...summary });
  return summary;
}
