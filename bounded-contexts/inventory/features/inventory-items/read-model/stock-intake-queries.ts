import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { InventoryProductSchema } from "../integrations/catalog/versioning";

export type IntakeCatalogItem = Readonly<{
  catalog_item_id: string;
  status: string;
  product_schema: InventoryProductSchema | null;
}>;

export async function readIntakeCatalogItems(
  db: PgQueryable,
  catalogItemIds: readonly string[],
): Promise<ReadonlyMap<string, IntakeCatalogItem>> {
  const result = await db.query<IntakeCatalogItem>(
    `SELECT catalog_item_id, status, product_schema
     FROM inventory_catalog_items
     WHERE catalog_item_id = ANY($1::text[])`,
    [[...new Set(catalogItemIds)]],
  );
  return new Map(result.rows.map((row) => [row.catalog_item_id, row]));
}

/** Copies the account holds of each Product of these Catalog Items, at every storage location. */
export async function sumStockByProduct(
  db: PgQueryable,
  accountId: string,
  catalogItemIds: readonly string[],
): Promise<ReadonlyMap<string, number>> {
  const result = await db.query<{ product_id: string; on_hand: number }>(
    `SELECT product_id, SUM(total_quantity)::integer AS on_hand
     FROM inventory_items
     WHERE account_id = $1
       AND catalog_catalog_item_id = ANY($2::text[])
     GROUP BY product_id`,
    [accountId, catalogItemIds],
  );
  return new Map(result.rows.map((row) => [row.product_id, row.on_hand]));
}

/** The item each Product's stock is kept on at a storage location: the oldest, when there are several. */
export async function findStockItemsByProduct(
  db: PgQueryable,
  accountId: string,
  storageLocationId: string,
  productIds: readonly string[],
): Promise<Map<string, string>> {
  const result = await db.query<{ product_id: string; item_id: string }>(
    `SELECT DISTINCT ON (product_id) product_id, item_id
     FROM inventory_items
     WHERE account_id = $1
       AND storage_location_id = $2
       AND product_id = ANY($3::text[])
     ORDER BY product_id, created_at ASC, item_id ASC`,
    [accountId, storageLocationId, productIds],
  );
  return new Map(result.rows.map((row) => [row.product_id, row.item_id]));
}
