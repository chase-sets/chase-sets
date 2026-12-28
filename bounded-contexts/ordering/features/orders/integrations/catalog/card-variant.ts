import { catalogSeedIds, singleCardBlueprintIds } from "@chase-sets/catalog-seed/ids";
import { extractIdFromStreamId } from "@chase-sets/event-core";
import { resolveProjectionDb, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { CATALOG_ITEM_STREAM_PREFIX } from "@chase-sets/event-core-postgres/catalog-mirror";

/** Which printing of a card Catalog says each item is now. An order copies it when it is placed. */
export const orderingCatalogCardVariantSchemaSql = `CREATE UNLOGGED TABLE IF NOT EXISTS ordering_catalog_card_variants (
  catalog_item_id text PRIMARY KEY,
  blueprint_id text NULL,
  card_variant text NULL
);`;

export function buildOrderingCatalogCardVariantProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  const keep =
    (
      column: "blueprint_id" | "card_variant",
      read: (data: Readonly<Record<string, unknown>>) => unknown,
    ): ProjectorHandlerMap[string] =>
    async (event, context) => {
      const data = event.data as Readonly<Record<string, unknown>>;
      if (column === "card_variant" && data.fieldId !== catalogSeedIds.fields.cardVariant) return;
      const value = read(data);
      await resolveProjectionDb(context, db).query(
        `INSERT INTO ordering_catalog_card_variants (catalog_item_id, ${column})
         VALUES ($1, $2)
         ON CONFLICT (catalog_item_id) DO UPDATE SET ${column} = EXCLUDED.${column}`,
        [
          extractIdFromStreamId(event.streamId, CATALOG_ITEM_STREAM_PREFIX),
          typeof value === "string" && value.trim() ? value : null,
        ],
      );
    };

  return {
    "catalog.catalog-item.blueprint-assigned": keep("blueprint_id", (data) => data.blueprintId),
    "catalog.catalog-item.field-value-set": keep("card_variant", (data) => data.value),
    "catalog.catalog-item.field-value-cleared": keep("card_variant", () => null),
  };
}

/** An item is missing from the answer when it isn't a single card, has no Card Variant, or hasn't arrived here yet. */
export async function getCardVariants(
  db: PgQueryable,
  catalogItemIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const result = await db.query<{ catalog_item_id: string; card_variant: string }>(
    `SELECT catalog_item_id, card_variant
     FROM ordering_catalog_card_variants
     WHERE catalog_item_id = ANY($1)
       AND blueprint_id = ANY($2)
       AND card_variant IS NOT NULL`,
    [[...new Set(catalogItemIds)], singleCardBlueprintIds],
  );
  return new Map(result.rows.map((row) => [row.catalog_item_id, row.card_variant]));
}
