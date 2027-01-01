import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";

/**
 * Brings `catalog_item_product_measures` level with `catalog_resolved_product_measures`, which every reader
 * still uses and which a worker of the release before this table writes alone.
 *
 * An item is behind when it has product rows and no item row, or an item row earlier than one of its product
 * rows. A statement takes the next items that are behind, in order of their id, builds their rows and commits, so
 * no transaction or lock outlives a batch and the product rows are only read. An item that is level costs an
 * index entry in each table, so a later run goes on from the items that are still behind.
 *
 * A run has a time budget: it stops after the batch that passes it, and the next run goes on. Each statement
 * has a time limit of its own, so a run ends within its budget and one batch.
 *
 * A fill row carries the time of the item's newest product row, and a publication's row the later time it was
 * written at. The fill replaces a row only with a later time, so it never replaces the row of a publication it
 * could not see yet with what it read before.
 */
export const itemProductMeasuresFillBatchSize = 100;
export const itemProductMeasuresFillBudgetMs = 60_000;
export const itemProductMeasuresFillStatementTimeoutMs = 15_000;
/** The count of what is left is only for the log, and gets less time than a batch. */
const itemsLeftTimeoutMs = 5_000;

/** The items after item id `$1` that are behind. The product rows' index gives an item's newest row first. */
const behindItemsSql = `SELECT item.catalog_item_id
  FROM catalog_items AS item
  CROSS JOIN LATERAL (
    SELECT product.updated_at
    FROM catalog_resolved_product_measures AS product
    WHERE product.catalog_item_id = item.catalog_item_id
    ORDER BY product.updated_at DESC
    LIMIT 1
  ) AS newest_product
  LEFT JOIN catalog_item_product_measures AS kept ON kept.catalog_item_id = item.catalog_item_id
  WHERE item.catalog_item_id > $1
    AND (kept.catalog_item_id IS NULL OR kept.updated_at < newest_product.updated_at)`;

/** One batch: the next `$2` items after item id `$1` that are behind. */
export const fillItemProductMeasuresBatchSql = `WITH behind AS (
  ${behindItemsSql}
  ORDER BY item.catalog_item_id
  LIMIT $2
), written AS (
  INSERT INTO catalog_item_product_measures (catalog_item_id, measures, products, updated_at)
  SELECT behind.catalog_item_id, built.measures, built.products, built.written_at
  FROM behind
  CROSS JOIN LATERAL (
    SELECT jsonb_agg(numbered.shared ORDER BY numbered.measure_no) FILTER (WHERE numbered.first_of_measure) AS measures,
           jsonb_object_agg(numbered.product_id, jsonb_build_array(numbered.measure_no, numbered.selected_options)) AS products,
           max(numbered.updated_at) AS written_at
    FROM (
      SELECT named.product_id,
             named.selected_options,
             named.shared,
             named.updated_at,
             dense_rank() OVER (ORDER BY named.shared) - 1 AS measure_no,
             row_number() OVER (PARTITION BY named.shared ORDER BY named.product_id) = 1 AS first_of_measure
      FROM (
        SELECT product.product_id,
               product.selected_options,
               product.updated_at,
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
SELECT (SELECT count(*) FROM behind)::int AS items,
       (SELECT max(behind.catalog_item_id) FROM behind) AS last_item_id,
       (SELECT count(*) FROM written)::int AS written`;

/** How many items after item id `$1` are behind. */
export const countItemProductMeasuresLeftSql = `SELECT count(*)::int AS items_left
FROM (
  ${behindItemsSql}
) AS behind`;

/**
 * The item rows whose item has no product row. A row that a publication changes while this waits for it is kept:
 * the statement removes a row only as it saw it.
 *
 * Each item row asks the product rows' index for one entry of its item and stops at the first. Asked as a join
 * (NOT EXISTS), every item row read a page of the product rows as well, which took longer than the statement's
 * time limit where those pages were not in memory.
 */
export const removeItemProductMeasuresWithoutProductsSql = `DELETE FROM catalog_item_product_measures AS kept
USING catalog_item_product_measures AS seen
WHERE seen.catalog_item_id = kept.catalog_item_id
  AND seen.updated_at = kept.updated_at
  AND (
    SELECT true
    FROM catalog_resolved_product_measures AS product
    WHERE product.catalog_item_id = seen.catalog_item_id
    LIMIT 1
  ) IS NULL`;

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

type FillProgress = Readonly<{
  batchSize: number;
  batches: number;
  items: number;
  written: number;
  elapsedMs: number;
}>;

export type ItemProductMeasuresFillLine = Readonly<
  | ({ type: "catalog.item-product-measures-fill.batch"; lastItemId: string; batchMs: number } & FillProgress)
  /** `removed` is null when the budget left no time to look for item rows without product rows. */
  | ({ type: "catalog.item-product-measures-fill.complete"; removed: number | null } & FillProgress)
  /** `itemsLeft` is null when the count did not end in its time. */
  | ({
      type: "catalog.item-product-measures-fill.paused";
      budgetMs: number;
      lastItemId: string;
      itemsLeft: number | null;
    } & FillProgress)
  | {
      type: "catalog.item-product-measures-fill.failed";
      step: ItemProductMeasuresFillStep;
      code: string | null;
      message: string;
    }
>;

/** What a run was doing: a batch of items that are behind, or the removal of item rows without product rows. */
export type ItemProductMeasuresFillStep = "batch" | "removal";

export type ItemProductMeasuresFillSummary = Readonly<{
  complete: boolean;
  batches: number;
  items: number;
  written: number;
  removed: number | null;
  itemsLeft: number | null;
  elapsedMs: number;
}>;

export type ItemProductMeasuresFillOptions = Readonly<{
  batchSize?: number;
  /** The run stops after the batch that passes it. */
  budgetMs?: number;
  /** The most one statement may take, waits for a lock included. */
  statementTimeoutMs?: number;
  signal?: AbortSignal;
  /** Receives a line for each batch and one at the end; by default they go to the process log as JSON. */
  log?: (line: ItemProductMeasuresFillLine) => void;
}>;

const logAsJson = (line: ItemProductMeasuresFillLine) => console.log(JSON.stringify(line));

/**
 * One statement in a transaction of its own, which carries the statement's time limit and nothing else. It
 * does not join a transaction its caller is in: a batch has to commit on its own.
 */
function bounded<Row extends Record<string, unknown>>(
  db: PgTransactionalPool,
  timeoutMs: number,
  text: string,
  values: readonly unknown[] = [],
) {
  return withPgTransaction(db.independentConnectionPool ?? db, async (client: PgQueryable) => {
    await client.query("SELECT set_config('statement_timeout', $1, true)", [`${Math.ceil(timeoutMs)}ms`]);
    return client.query<Row>(text, values);
  });
}

/**
 * Fills until every item is level or the budget is passed, and reports which. It throws what a statement
 * throws, its time limit included; what earlier batches wrote stays.
 */
export function fillItemProductMeasures(
  db: PgTransactionalPool,
  options: ItemProductMeasuresFillOptions = {},
): Promise<ItemProductMeasuresFillSummary> {
  return fill(db, options, { step: "batch" });
}

/** The fill, which notes in `at` the step it is in, for the one who reports a failure. */
async function fill(
  db: PgTransactionalPool,
  options: ItemProductMeasuresFillOptions,
  at: { step: ItemProductMeasuresFillStep },
): Promise<ItemProductMeasuresFillSummary> {
  const batchSize = options.batchSize ?? itemProductMeasuresFillBatchSize;
  const budgetMs = options.budgetMs ?? itemProductMeasuresFillBudgetMs;
  const statementTimeoutMs = options.statementTimeoutMs ?? itemProductMeasuresFillStatementTimeoutMs;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new Error("The Product Measure fill needs a batch of at least one item.");
  }
  if (!(statementTimeoutMs >= 1)) {
    throw new Error("The Product Measure fill needs a time limit for its statements.");
  }
  const log = options.log ?? logAsJson;
  const started = performance.now();
  const elapsedMs = (since = started) => Math.round(performance.now() - since);
  let afterItemId = "";
  let batches = 0;
  let items = 0;
  let written = 0;
  let complete = false;

  do {
    options.signal?.throwIfAborted();
    const batchStarted = performance.now();
    const result = await bounded<{ items: number; last_item_id: string | null; written: number }>(
      db,
      statementTimeoutMs,
      fillItemProductMeasuresBatchSql,
      [afterItemId, batchSize],
    );
    const batch = result.rows[0];
    if (batch?.last_item_id) {
      batches += 1;
      items += batch.items;
      written += batch.written;
      afterItemId = batch.last_item_id;
      log({
        type: "catalog.item-product-measures-fill.batch",
        batchSize,
        batches,
        items,
        written,
        lastItemId: afterItemId,
        batchMs: elapsedMs(batchStarted),
        elapsedMs: elapsedMs(),
      });
    }
    complete = !batch || batch.items < batchSize;
  } while (!complete && elapsedMs() < budgetMs);

  if (complete) {
    at.step = "removal";
    const removed =
      elapsedMs() < budgetMs
        ? ((await bounded(db, statementTimeoutMs, removeItemProductMeasuresWithoutProductsSql)).rowCount ?? 0)
        : null;
    const summary = { batches, items, written, elapsedMs: elapsedMs() };
    log({ type: "catalog.item-product-measures-fill.complete", batchSize, ...summary, removed });
    return { complete, ...summary, removed, itemsLeft: 0 };
  }

  const itemsLeft = await bounded<{ items_left: number }>(
    db,
    Math.min(itemsLeftTimeoutMs, statementTimeoutMs),
    countItemProductMeasuresLeftSql,
    [afterItemId],
  ).then(
    (result) => result.rows[0]?.items_left ?? null,
    () => null,
  );
  const summary = { batches, items, written, elapsedMs: elapsedMs() };
  log({
    type: "catalog.item-product-measures-fill.paused",
    batchSize,
    budgetMs,
    ...summary,
    lastItemId: afterItemId,
    itemsLeft,
  });
  return { complete, ...summary, removed: null, itemsLeft };
}

/**
 * The fill as a bootstrap runs it: within its budget, and never the reason a bootstrap fails. What a run could
 * not do it reports, and the next bootstrap goes on from the items that are still behind.
 */
export async function fillItemProductMeasuresAtBootstrap(
  db: PgTransactionalPool,
  options: ItemProductMeasuresFillOptions = {},
): Promise<ItemProductMeasuresFillSummary | null> {
  const at: { step: ItemProductMeasuresFillStep } = { step: "batch" };
  try {
    return await fill(db, options, at);
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }
    const code = (error as { code?: unknown } | null)?.code;
    (options.log ?? logAsJson)({
      type: "catalog.item-product-measures-fill.failed",
      step: at.step,
      code: typeof code === "string" ? code : null,
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
