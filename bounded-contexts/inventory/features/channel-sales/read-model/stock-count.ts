import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { importAdjustmentReasons } from "../../import-batches/domain/import-source-adapters";
import { maximumCorrectedItems } from "../../inventory-items/api/corrected-item";

/**
 * When an item's stock was last counted, so a channel sale made before then is not taken out again.
 * `countedAt`: when the newest file that set its exact quantity arrived, or when the item first came
 * into stock. `correctedAt`: when the seller last corrected the quantity by hand, which may or may
 * not have been for that sale.
 *
 * Correcting a card's details moves it to another item and counts nothing. A sale of the item it left
 * takes the card from where it is now (`correctedItemOf`), so what was counted there since counts too.
 * Counts by hand are read from the events, like the card: a count not read yet would record a sale twice.
 */
export type InventoryStockCount = Readonly<{ countedAt: string; correctedAt: string | null }>;

/** Null while Inventory does not show the item for this account yet. */
export async function readInventoryStockCount(
  db: PgQueryable,
  input: Readonly<{ accountId: string; inventoryItemId: string }>,
): Promise<InventoryStockCount | null> {
  const { rows } = await db.query<{ counted_at: Date | string; corrected_at: Date | string | null }>(
    `WITH RECURSIVE card AS (
       SELECT $2::text AS item_id,1 AS step
       UNION ALL
       SELECT latest.payload->>'correctedToItemId',card.step+1 FROM card
       CROSS JOIN LATERAL (SELECT event.payload FROM event_store_events event
         WHERE event.stream_id='inventory.item-'||card.item_id AND event.event_type='inventory.item.adjusted'
         ORDER BY event.stream_version DESC LIMIT 1) latest
       WHERE latest.payload ? 'correctedToItemId' AND card.step<=$4
     ), imported AS (
       SELECT line.committed_inventory_item_id AS item_id,batch.created_at,line.quantity_mode
       FROM inventory_import_batch_rows line JOIN inventory_import_batches batch ON batch.batch_id=line.batch_id
       WHERE line.committed_inventory_item_id IN (SELECT item_id FROM card) AND batch.account_id=$1
     )
     SELECT GREATEST(
         LEAST(item.created_at,(SELECT min(created_at) FROM imported WHERE imported.item_id=item.item_id)),
         (SELECT max(created_at) FROM imported WHERE quantity_mode='replace')
       ) AS counted_at,
       (SELECT max(hand.counted_at) FROM card
        CROSS JOIN LATERAL (SELECT max(event.occurred_at) AS counted_at FROM event_store_events event
          WHERE event.stream_id='inventory.item-'||card.item_id AND event.event_type='inventory.item.adjusted'
            AND NOT event.payload ? 'correctedToItemId'
            AND COALESCE(event.payload->>'reasonCode','correction')='correction'
            AND event.payload->>'reason'<>ALL($3::text[])) hand) AS corrected_at
     FROM inventory_items item WHERE item.account_id=$1 AND item.item_id=$2`,
    [input.accountId, input.inventoryItemId, Object.values(importAdjustmentReasons), maximumCorrectedItems],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    countedAt: new Date(row.counted_at).toISOString(),
    correctedAt: row.corrected_at === null ? null : new Date(row.corrected_at).toISOString(),
  };
}
