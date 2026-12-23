import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { importAdjustmentReasons } from "../../import-batches/domain/import-source-adapters";

/**
 * When an item's stock was last counted, so a channel sale made before then is not taken out again.
 * `countedAt`: when the newest file that set its exact quantity arrived, or when the item first came
 * into stock. `correctedAt`: when the seller last corrected the quantity by hand, which may or may
 * not have been for that sale.
 */
export type InventoryStockCount = Readonly<{ countedAt: string; correctedAt: string | null }>;

/** Null while Inventory does not show the item for this account yet. */
export async function readInventoryStockCount(
  db: PgQueryable,
  input: Readonly<{ accountId: string; inventoryItemId: string }>,
): Promise<InventoryStockCount | null> {
  const { rows } = await db.query<{ counted_at: Date | string; corrected_at: Date | string | null }>(
    `WITH imported AS (
       SELECT batch.created_at,line.quantity_mode FROM inventory_import_batch_rows line
       JOIN inventory_import_batches batch ON batch.batch_id=line.batch_id
       WHERE line.committed_inventory_item_id=$2 AND batch.account_id=$1
     )
     SELECT GREATEST(
         LEAST(item.created_at,(SELECT min(created_at) FROM imported)),
         (SELECT max(created_at) FROM imported WHERE quantity_mode='replace')
       ) AS counted_at,
       (SELECT max(entry.occurred_at) FROM inventory_item_ledger entry
        WHERE entry.item_id=item.item_id AND entry.kind='adjusted'
          AND COALESCE(entry.reason_code,'correction')='correction' AND entry.reason<>ALL($3::text[])) AS corrected_at
     FROM inventory_items item WHERE item.account_id=$1 AND item.item_id=$2`,
    [input.accountId, input.inventoryItemId, Object.values(importAdjustmentReasons)],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    countedAt: new Date(row.counted_at).toISOString(),
    correctedAt: row.corrected_at === null ? null : new Date(row.corrected_at).toISOString(),
  };
}
