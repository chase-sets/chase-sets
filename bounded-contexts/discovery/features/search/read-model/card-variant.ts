import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** The printing of one Search Index row, in Catalog's own words; null when it has none. */
export function cardVariantValueSql(row: string): string {
  return `nullif(btrim(jsonb_path_query_first(${row}.field_filter_values, '$[*] ? (@.fieldId == "${catalogSeedIds.fields.cardVariant}").valueLabel') #>> '{}'), '')`;
}

/**
 * The `card_variant` column of a list read. It looks the row up again by its id, which PostgreSQL leaves until
 * after the sort and limit, so a broad search reads the stored values of its page and not of every match.
 */
export function cardVariantColumnSql(catalogItemId: string): string {
  return `(SELECT ${cardVariantValueSql("printed")} FROM discovery_search_items AS printed WHERE printed.catalog_item_id = ${catalogItemId}) AS card_variant`;
}

export type DiscoveryCardVariant = Readonly<{ catalog_item_id: string; card_variant: string }>;

/** The printings of public items named by id, for a page whose own context does not keep them. */
export async function listCardVariants(
  db: PgQueryable,
  catalogItemIds: readonly string[],
): Promise<DiscoveryCardVariant[]> {
  const { rows } = await db.query<DiscoveryCardVariant>(
    `SELECT catalog_item_id, card_variant
     FROM (
       SELECT printed.catalog_item_id, ${cardVariantValueSql("printed")} AS card_variant
       FROM discovery_search_items AS printed
       WHERE printed.catalog_item_id = ANY($1::text[]) AND printed.status = 'active'
     ) AS item
     WHERE card_variant IS NOT NULL
     ORDER BY catalog_item_id`,
    [catalogItemIds],
  );
  return rows;
}
