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
  catalog_item_id: string;
  selected_options: readonly { dimensionId: string; optionId: string }[];
  measure_snapshot: ProductMeasureSnapshot | null;
  missing_reason: string | null;
  updated_at: string;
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
  const result = await db.query<Pick<CatalogResolvedProductMeasureRow, "product_id" | "measure_snapshot">>(
    `SELECT product_id, measure_snapshot FROM catalog_resolved_product_measures
     WHERE product_id = ANY($1::text[])`,
    [productIds],
  );
  return result.rows;
}

export async function listResolvedProductMeasures(db: PgQueryable, catalogItemId?: string | null) {
  const values: string[] = [];
  const where = catalogItemId ? "WHERE catalog_item_id = $1" : "";
  if (catalogItemId) {
    values.push(catalogItemId);
  }
  const result = await db.query<{
    product_id: string;
    catalog_item_id: string;
    selected_options: unknown;
    measure_snapshot: unknown;
    missing_reason: string | null;
    updated_at: string;
  }>(
    catalogIsoUtcListSql(
      `SELECT *
     FROM catalog_resolved_product_measures
     ${where}
     ORDER BY catalog_item_id ASC, product_id ASC`,
      "updated_at",
    ),
    values,
  );

  return result.rows.map((row) => ({
    ...row,
    selected_options: selectedOptionsFromUnknown(row.selected_options),
    measure_snapshot:
      typeof row.measure_snapshot === "object" && row.measure_snapshot !== null
        ? (row.measure_snapshot as ProductMeasureSnapshot)
        : null,
  }));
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
