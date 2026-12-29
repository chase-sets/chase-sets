import type { InsufficientStockError } from "../../../support/runtime-support/common";
import { InventoryDomainError } from "../../../support/runtime-support/common";
import type { InventoryImportQuantityMode } from "./import-source-adapters";

/** An accepted row that cannot change stock, and what the seller reads on it instead. */
export type InventoryImportRowRefusal = Readonly<{ row_id: string; message: string }>;

/** A row the seller's stock no longer fits by the time it is imported. Only that row is refused. */
export class ImportRowStockRefused extends InventoryDomainError {}

const NAMED_ROWS = 5;

function rowList(rowNumbers: readonly number[]): string {
  if (rowNumbers.length === 1) return `Row ${rowNumbers[0]}`;
  const named = rowNumbers.slice(0, NAMED_ROWS).map(String);
  const last = rowNumbers.length > NAMED_ROWS ? `${rowNumbers.length - NAMED_ROWS} more` : named.pop();
  return `Rows ${named.join(", ")} and ${last}`;
}

export function repeatedStockMessage(rowNumbers: readonly number[]): string {
  return `${rowList(rowNumbers)} set the stock of the same item at the same location, so they can't be imported as they are. Put the total in one row, then upload that row again.`;
}

export function stockAlreadySetMessage(importedRowNumbers: readonly number[]): string {
  return `${rowList(importedRowNumbers)} already set the stock of this item at this location, so this row was not imported. If the stock is wrong, change it from the item's stock page.`;
}

/** Says nothing about which certificate is missing: a file checked by an earlier release didn't note them. */
export function gradedCardsMessage(rowNumbers: readonly number[]): string {
  return `${rowList(rowNumbers)} are for the same graded item at the same location, so they can't be imported as they are. Check that each row has a grader and a certificate number, then upload these rows again.`;
}

export function missingCertificateMessage(rowNumbers: readonly number[]): string {
  return `${rowList(rowNumbers)} are for the same graded item at the same location, and not every row has a grader and a certificate number, so they can't be imported as they are. Give each card both, then upload these rows again.`;
}

export function uncertainCardsMessage(rowNumbers: readonly number[]): string {
  return `${rowList(rowNumbers)} are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are. Change the stock from the item's stock page.`;
}

export const oneCardOfSeveralMessage =
  "This row is one graded card, but your stock entry holds more than one. This row was not imported. Change the stock from the item's stock page.";

export const severalEntriesMessage =
  "You have more than one stock entry for this item at this location, and they don't add up to what this file says. This row was not imported. Change each entry from its stock page.";

export const severalEntriesToReduceMessage =
  "You have more than one stock entry for this item at this location, and no single one has enough for this row to take away. This row was not imported. Change each entry from its stock page.";

export const nothingAddedMessage = "This row was not imported, and nothing was added for it.";

export const unreadableStockMessage =
  "We can't read this item's stock history, so its stock can't change. This row was not imported. Contact support.";

export const stockLimitMessage =
  "This row would bring this item above 2,147,483,647, the most we can record. It was not imported. Check the quantity, then upload this row again.";

/** What a row says when its item cannot give up the stock the row takes away. */
export function insufficientStockMessage(
  quantityMode: InventoryImportQuantityMode,
  error: Pick<InsufficientStockError, "reason" | "heldQuantity">,
): string {
  if (error.reason === "held") {
    const held = error.heldQuantity;
    const change = quantityMode === "replace" ? "Use a higher quantity" : "Take away fewer";
    return `${held} of this item ${held === 1 ? "is" : "are"} held, for example for an order, so stock can't go below ${held}. This row was not imported. ${change}, or upload this row again when the hold ends.`;
  }
  // A Replace row never asks for less than zero, so the stock it was compared with changed under it.
  return quantityMode === "replace"
    ? "Stock changed while this row was importing. It was not imported. Upload this row again."
    : "This row takes away more than you have at this location. It was not imported. Check the quantity, then upload this row again.";
}
