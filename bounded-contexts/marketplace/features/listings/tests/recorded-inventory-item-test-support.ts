import type { InventoryItemGradedCardAuthority } from "../../../support/runtime-support";

export type RecordedInventoryItem = NonNullable<Awaited<ReturnType<InventoryItemGradedCardAuthority["resolve"]>>>;

/** Inventory's answer for a raw item recorded once, for fixtures whose subject is something else. */
export function recordedInventoryItem(facts: Partial<RecordedInventoryItem> = {}): RecordedInventoryItem {
  return {
    gradedCard: null,
    selectedOptions: [],
    catalogItemId: "cat_1",
    productId: "cat_1::",
    storageLocationId: "loc_1",
    totalQuantity: 2,
    acquisitionCostAmount: null,
    acquisitionCostCurrencyCode: null,
    streamVersion: 1,
    ...facts,
  };
}
