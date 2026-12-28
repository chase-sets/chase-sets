import { createHash } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { optionApplicabilitySql, type listProductMeasureProfiles } from "./queries";

/** Raise this when the same inputs resolve to other measures, so that every Blueprint's items are checked again. */
const sweepVersion = 1;

/** How far the check of one Blueprint's items has come, for the rules and profiles that `fingerprint` covers. */
export type ProductMeasureSweep = Readonly<{
  blueprintId: string;
  fingerprint: string;
  afterItemId: string;
  failedItems: number;
  lastError: string | null;
}>;

/**
 * Dimensions with an Option that ever applied only with certain others. The events say so: a rebuild replays the
 * Options' rows, which are missing or carry clauses that were lifted since until it ends.
 */
const conditionalDimensionsSql = `SELECT DISTINCT substr(stream_id, length('catalog.dimension-') + 1) AS dimension_id
       FROM event_store_events
       WHERE event_type IN ('catalog.dimension.option-added', 'catalog.dimension.option-revised')
         AND payload -> 'appliesWhen' <> '[]'::jsonb`;

/**
 * The last rebuild of a projection's rows. An item event during the rebuild resolves from what the rows are then, and
 * they can end as they were before it, so only the rebuild shows that the items need a check. It changes twice: when
 * the rebuild ends, and two minutes later, when a reaction that read the rows before the end has appended, because one
 * pass of it ends within 40 seconds.
 */
const lastRebuildSql = (projectionName: string) => `(
         SELECT generation.active_generation::text
           || CASE WHEN generation.cutover_at < now() - interval '2 minutes' THEN '' ELSE ' recent' END
         FROM event_projection_group_generations AS generation
         WHERE generation.target_context_name = 'catalog'
           AND generation.projection_name = '${projectionName}'
       )`;

/**
 * Every Blueprint has the first, also one whose rules never changed: a reaction reads the row again after it saw the
 * Blueprint as published, and can find it missing. The second is null for a Blueprint without a conditional Dimension.
 */
const rebuildsSql = `${lastRebuildSql("catalog-blueprint-projection")} AS blueprints_rebuild,
       CASE WHEN EXISTS (
         SELECT 1 FROM conditional_dimensions AS dimension
         WHERE blueprint.dimension_rules @> jsonb_build_array(jsonb_build_object('dimensionId', dimension.dimension_id))
       ) THEN ${lastRebuildSql("catalog-dimension-projection")} END AS options_rebuild`;

/**
 * The first Blueprint whose items are not all checked against its rules, the Options that only apply with certain other
 * Options, and the profiles that can match it. A change to any of them, or a rebuild of the Blueprints' or those
 * Options' rows, starts its items from the beginning, and items that failed are tried again after an hour.
 */
export async function nextProductMeasureSweep(
  db: PgQueryable,
  profiles: Awaited<ReturnType<typeof listProductMeasureProfiles>>,
): Promise<ProductMeasureSweep | null> {
  const blueprints = await db.query<{
    blueprint_id: string;
    dimension_rules: unknown;
    canonical_dimension_order: unknown;
    option_applicability: readonly unknown[];
    blueprints_rebuild: string | null;
    options_rebuild: string | null;
    fingerprint: string | null;
    after_item_id: string;
    failed_items: number;
    last_error: string | null;
    completed: boolean;
    retry_due: boolean;
  }>(
    `WITH conditional_dimensions AS MATERIALIZED (
       ${conditionalDimensionsSql}
     )
     SELECT blueprint.blueprint_id,
       blueprint.dimension_rules,
       blueprint.canonical_dimension_order,
       ${optionApplicabilitySql},
       ${rebuildsSql},
       sweep.fingerprint,
       sweep.after_item_id,
       sweep.failed_items,
       sweep.last_error,
       sweep.completed_at IS NOT NULL AS completed,
       COALESCE(sweep.failed_items > 0 AND sweep.completed_at < now() - interval '1 hour', false) AS retry_due
     FROM catalog_blueprints AS blueprint
     LEFT JOIN catalog_product_measure_sweeps AS sweep
       ON sweep.blueprint_id = blueprint.blueprint_id
     WHERE blueprint.status <> 'draft'
     ORDER BY blueprint.blueprint_id ASC`,
  );
  for (const row of blueprints.rows) {
    const blueprintId = row.blueprint_id;
    const inputs = [
      sweepVersion,
      row.dimension_rules,
      row.canonical_dimension_order,
      // In the order they match. A profile's name and the time the seed last wrote it change no measure.
      profiles
        .filter((profile) => profile.match_blueprint_id === null || profile.match_blueprint_id === blueprintId)
        .map((profile) => [
          profile.status,
          profile.match_category_ids,
          profile.match_selected_options,
          profile.match_field_values,
          profile.measure_snapshot,
        ]),
      // Left out when empty, so that a Blueprint whose Options always apply is not checked again for nothing.
      ...(row.option_applicability.length > 0 ? [row.option_applicability] : []),
      ...(row.blueprints_rebuild === null ? [] : [{ blueprintsRebuild: row.blueprints_rebuild }]),
      ...(row.options_rebuild === null ? [] : [{ optionsRebuild: row.options_rebuild }]),
    ];
    const fingerprint = createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
    if (row.fingerprint !== fingerprint || row.retry_due) {
      return { blueprintId, fingerprint, afterItemId: "", failedItems: 0, lastError: null };
    }
    if (!row.completed) {
      return {
        blueprintId,
        fingerprint,
        afterItemId: row.after_item_id,
        failedItems: row.failed_items,
        lastError: row.last_error,
      };
    }
  }
  return null;
}

/**
 * Two sweeps may save over each other. That only checks some items twice: a saved position never lies past an item
 * that was not checked, and a sweep of older rules leaves a fingerprint that no longer matches.
 */
export async function saveProductMeasureSweep(
  db: PgQueryable,
  sweep: ProductMeasureSweep,
  completed: boolean,
): Promise<void> {
  await db.query(
    `INSERT INTO catalog_product_measure_sweeps (
       blueprint_id,
       fingerprint,
       after_item_id,
       failed_items,
       last_error,
       completed_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::boolean THEN now() END, now())
     ON CONFLICT (blueprint_id) DO UPDATE SET
       fingerprint = EXCLUDED.fingerprint,
       after_item_id = EXCLUDED.after_item_id,
       failed_items = EXCLUDED.failed_items,
       last_error = EXCLUDED.last_error,
       completed_at = EXCLUDED.completed_at,
       updated_at = EXCLUDED.updated_at`,
    [sweep.blueprintId, sweep.fingerprint, sweep.afterItemId, sweep.failedItems, sweep.lastError, completed],
  );
}
