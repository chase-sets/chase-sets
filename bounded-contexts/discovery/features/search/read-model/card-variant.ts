import { catalogSeedIds } from "@chase-sets/catalog-seed";

const { blueprints, fields } = catalogSeedIds;

/**
 * The Card Variant field names a card's printing only on these Blueprints. An imported sealed product keeps
 * its form key there, such as `booster-pack`, which is not a printing and is never shown.
 */
const CARD_BLUEPRINT_IDS = [
  blueprints.pokemonCardSingle,
  blueprints.magicCardPrint,
  blueprints.onePieceCardPrint,
  blueprints.lorcanaCardPrint,
  blueprints.yugiohCardPrint,
];

/** The printing of one Search Index row, in Catalog's own words; null for a sealed product or when it has none. */
export function cardVariantValueSql(row: string): string {
  return `CASE WHEN ${row}.blueprint_id IN (${CARD_BLUEPRINT_IDS.map((id) => `'${id}'`).join(", ")}) THEN nullif(btrim(jsonb_path_query_first(${row}.field_filter_values, '$[*] ? (@.fieldId == "${fields.cardVariant}").valueLabel') #>> '{}'), '') END`;
}

/**
 * The `card_variant` column of a list read. It looks the row up again by its id, which PostgreSQL leaves until
 * after the sort and limit, so a broad search reads the stored values of its page and not of every match.
 */
export function cardVariantColumnSql(catalogItemId: string): string {
  return `(SELECT ${cardVariantValueSql("printed")} FROM discovery_search_items AS printed WHERE printed.catalog_item_id = ${catalogItemId}) AS card_variant`;
}
