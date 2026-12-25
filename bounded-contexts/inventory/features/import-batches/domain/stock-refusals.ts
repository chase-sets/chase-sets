import type { InsufficientStockError } from "../../../support/runtime-support/common";
import type { InventoryImportQuantityMode } from "./import-source-adapters";

/** An accepted row that cannot change stock, and what the seller reads on it instead. */
export type InventoryImportRowRefusal = Readonly<{ row_id: string; message: string }>;

type StockTargetRow = Readonly<{
  row_id: string;
  row_number: number;
  status: string;
  quantity_mode: InventoryImportQuantityMode;
  catalog_item_id: string | null;
  product_id: string | null;
  storage_location_id: string | null;
}>;

const NAMED_ROWS = 5;

function rowList(rowNumbers: readonly number[]): string {
  const named = rowNumbers.slice(0, NAMED_ROWS).map(String);
  const last = rowNumbers.length > NAMED_ROWS ? `${rowNumbers.length - NAMED_ROWS} more` : named.pop();
  return `${named.join(", ")} and ${last}`;
}

/**
 * Replace rows that set the same stock contradict each other: whichever ran last would win. None of them
 * runs, whatever their quantities, because two rows with 3 copies may also mean 6. A row already imported
 * still counts against the rows that are not.
 */
export function repeatedStockTargetRefusals(rows: readonly StockTargetRow[]): readonly InventoryImportRowRefusal[] {
  const targets = new Map<string, StockTargetRow[]>();
  for (const row of rows) {
    if (row.quantity_mode !== "replace" || (row.status !== "accepted" && row.status !== "committed")) continue;
    if (!row.catalog_item_id || !row.product_id || !row.storage_location_id) continue;
    const target = JSON.stringify([row.catalog_item_id, row.product_id, row.storage_location_id]);
    const sameTarget = targets.get(target);
    if (sameTarget) sameTarget.push(row);
    else targets.set(target, [row]);
  }
  return [...targets.values()]
    .filter((sameTarget) => sameTarget.length > 1)
    .flatMap((sameTarget) => {
      const rowNumbers = sameTarget.map((row) => row.row_number).sort((left, right) => left - right);
      const message = `Rows ${rowList(rowNumbers)} set the stock of the same item at the same location. Nothing was changed. Put the total in one row, then upload that row again.`;
      return sameTarget.filter((row) => row.status === "accepted").map((row) => ({ row_id: row.row_id, message }));
    });
}

/** What a row says when its item cannot give up the stock the row takes away. */
export function insufficientStockMessage(
  quantityMode: InventoryImportQuantityMode,
  error: Pick<InsufficientStockError, "reason" | "heldQuantity">,
): string {
  if (error.reason === "held") {
    const held = error.heldQuantity;
    return `${held} of this item ${held === 1 ? "is" : "are"} held, for example for an order, so stock can't go below ${held}. Nothing was changed. Use a higher quantity, or upload this row again when the hold ends.`;
  }
  // A Replace row never asks for less than zero, so the stock it was compared with changed under it.
  return quantityMode === "replace"
    ? "Stock changed while this row was importing. Nothing was changed. Upload this row again."
    : "This row takes away more than you have at this location. Nothing was changed. Check the quantity, then upload this row again.";
}
