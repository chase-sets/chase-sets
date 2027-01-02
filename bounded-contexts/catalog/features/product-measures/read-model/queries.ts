import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ProductMeasureSnapshot } from "@chase-sets/product-measures";
import { catalogIsoUtcListSql } from "../../../support/runtime-support/iso-utc-timestamp";

export type CatalogProductMeasureProfileRow = Readonly<{
  profile_id: string;
  key: string;
  name: string;
  status: string;
  match_blueprint_id: string | null;
  match_category_ids: readonly string[];
  match_selected_options: readonly { dimensionId: string; optionId: string }[];
  match_field_values: readonly { fieldId: string; value: string }[];
  measure_snapshot: ProductMeasureSnapshot;
  precedence: number;
  updated_at: string;
}>;

export type CatalogResolvedProductMeasureRow = Readonly<{
  product_id: string;
  measure_snapshot: ProductMeasureSnapshot | null;
}>;

/**
 * The Options of a Blueprint's Dimensions that can be selected only with certain other Options. A read of
 * `catalog_blueprints AS blueprint` selects it, so that it sees the Blueprint and its Options at the same moment.
 */
export const optionApplicabilitySql = `COALESCE((
         SELECT jsonb_agg(
           jsonb_build_object(
             'dimensionId', option.dimension_id,
             'optionId', option.option_id,
             'appliesWhen', option.applies_when
           ) ORDER BY option.dimension_id, option.option_id
         )
         FROM catalog_dimension_options AS option
         WHERE option.applies_when <> '[]'::jsonb
           AND blueprint.dimension_rules @> jsonb_build_array(jsonb_build_object('dimensionId', option.dimension_id))
       ), '[]'::jsonb) AS option_applicability`;

// Every product covered by a source profile must still match a profile. A destination
// with fewer restrictions also covers it. Global profiles survive the move as they are.
export async function keepsMeasureCoverage(db: PgQueryable, from: string, to: string): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 AS missing
     FROM catalog_product_measure_profiles AS source
     WHERE source.status IN ('active', 'active-by-field') AND source.match_blueprint_id = $1
       AND NOT EXISTS (
         SELECT 1 FROM catalog_product_measure_profiles AS destination
         WHERE destination.status IN ('active', 'active-by-field')
           AND (destination.match_blueprint_id = $2 OR destination.match_blueprint_id IS NULL)
           AND source.match_category_ids @> destination.match_category_ids
           AND source.match_field_values @> destination.match_field_values
           AND source.match_selected_options @> destination.match_selected_options
       ) LIMIT 1`,
    [from, to],
  );
  return result.rows.length === 0;
}

export async function listProductMeasureProfiles(db: PgQueryable) {
  const result = await db.query<{
    profile_id: string;
    key: string;
    name: string;
    status: string;
    match_blueprint_id: string | null;
    match_category_ids: unknown;
    match_selected_options: unknown;
    match_field_values: unknown;
    measure_snapshot: unknown;
    precedence: number;
    updated_at: string;
  }>(
    catalogIsoUtcListSql(
      `SELECT *
     FROM catalog_product_measure_profiles
     ORDER BY precedence ASC, key ASC`,
      "updated_at",
    ),
  );

  return result.rows.map((row) => ({
    ...row,
    match_category_ids: Array.isArray(row.match_category_ids) ? row.match_category_ids.map(String) : [],
    match_selected_options: selectedOptionsFromUnknown(row.match_selected_options),
    match_field_values: fieldValuesFromUnknown(row.match_field_values),
    measure_snapshot: row.measure_snapshot as ProductMeasureSnapshot,
  }));
}

export async function listResolvedProductMeasuresByProductIds(db: PgQueryable, productIds: readonly string[]) {
  if (!productIds.length) return [];
  // An item's one row lists its products, each with the place of its measure among the item's different measures
  // and its selected options. The item's id is what a product's id has before its first "::". A product the row
  // does not list has no measure, so an emptied row reads as no row. OFFSET 0 keeps each lookup a step of its own,
  // so the row's products and measures are unpacked once for a product, not once for each use of the result.
  const result = await db.query<Pick<CatalogResolvedProductMeasureRow, "product_id" | "measure_snapshot">>(
    `SELECT requested.product_id,
            CASE WHEN jsonb_typeof(shared.measure) = 'object'
                 THEN shared.measure
                   || jsonb_build_object('productId', requested.product_id, 'selectedOptions', listed.product -> 1)
                 ELSE nullif(shared.measure, 'null'::jsonb)
            END AS measure_snapshot
     FROM (SELECT DISTINCT unnest($1::text[]) AS product_id) AS requested
     JOIN catalog_item_product_measures AS kept
       ON kept.catalog_item_id = split_part(requested.product_id, '::', 1)
     CROSS JOIN LATERAL (SELECT kept.products -> requested.product_id AS product OFFSET 0) AS listed
     CROSS JOIN LATERAL (SELECT kept.measures -> (listed.product ->> 0)::int AS measure OFFSET 0) AS shared
     WHERE listed.product IS NOT NULL`,
    [productIds],
  );
  return result.rows;
}

/** The Fields that hold one text, which are the only ones a profile can match. */
export function fieldValuesFromUnknown(value: unknown): { fieldId: string; value: string }[] {
  return (Array.isArray(value) ? value : []).flatMap((entry: { fieldId?: unknown; value?: unknown } | null) =>
    typeof entry?.fieldId === "string" && typeof entry.value === "string"
      ? [{ fieldId: entry.fieldId, value: entry.value }]
      : [],
  );
}

function selectedOptionsFromUnknown(value: unknown) {
  return Array.isArray(value)
    ? value
        .map((entry) => {
          if (typeof entry !== "object" || entry === null) {
            return null;
          }
          const candidate = entry as { dimensionId?: unknown; optionId?: unknown };
          return typeof candidate.dimensionId === "string" && typeof candidate.optionId === "string"
            ? { dimensionId: candidate.dimensionId, optionId: candidate.optionId }
            : null;
        })
        .filter((entry): entry is { dimensionId: string; optionId: string } => entry !== null)
    : [];
}
