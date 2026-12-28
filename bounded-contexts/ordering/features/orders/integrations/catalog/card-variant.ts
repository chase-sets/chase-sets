import { catalogSeedIds, singleCardBlueprintIds } from "@chase-sets/catalog-seed/ids";
import { extractIdFromStreamId } from "@chase-sets/event-core";
import {
  defineProjectorHandlers,
  resolveProjectionDb,
  type ProjectorHandlerContext,
  type ProjectorHandlerMap,
} from "@chase-sets/event-core/projector";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { CATALOG_ITEM_STREAM_PREFIX } from "@chase-sets/event-core-postgres/catalog-mirror";

/** Which printing of a card Catalog says each item is now. An order copies it when it is placed. */
export const orderingCatalogCardVariantSchemaSql = `CREATE UNLOGGED TABLE IF NOT EXISTS ordering_catalog_card_variants (
  catalog_item_id text PRIMARY KEY,
  blueprint_id text NULL,
  card_variant text NULL
);`;

export function buildOrderingCatalogCardVariantProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  const keep = async (
    context: ProjectorHandlerContext | undefined,
    streamId: string,
    column: "blueprint_id" | "card_variant",
    value: unknown,
  ) => {
    await resolveProjectionDb(context, db).query(
      `INSERT INTO ordering_catalog_card_variants (catalog_item_id, ${column})
       VALUES ($1, $2)
       ON CONFLICT (catalog_item_id) DO UPDATE SET ${column} = EXCLUDED.${column}`,
      [
        extractIdFromStreamId(streamId, CATALOG_ITEM_STREAM_PREFIX),
        typeof value === "string" && value.trim() ? value : null,
      ],
    );
  };
  const { cardVariant } = catalogSeedIds.fields;

  return defineProjectorHandlers<
    Pick<
      ChaseSetsEventPayloads,
      | "catalog.catalog-item.blueprint-assigned"
      | "catalog.catalog-item.field-value-set"
      | "catalog.catalog-item.field-value-cleared"
    >
  >({
    "catalog.catalog-item.blueprint-assigned": async ({ streamId, data }, context) =>
      keep(context, streamId, "blueprint_id", data.blueprintId),
    "catalog.catalog-item.field-value-set": async ({ streamId, data }, context) => {
      if (data.fieldId === cardVariant) await keep(context, streamId, "card_variant", data.value);
    },
    "catalog.catalog-item.field-value-cleared": async ({ streamId, data }, context) => {
      if (data.fieldId === cardVariant) await keep(context, streamId, "card_variant", null);
    },
  });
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
