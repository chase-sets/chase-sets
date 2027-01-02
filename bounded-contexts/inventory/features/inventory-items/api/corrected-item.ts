import type { StoredEvent } from "@chase-sets/event-core/storage";

/** How often one card's details can have been corrected for its items to still be followed. */
export const maximumCorrectedItems = 20;

/** The item an empty one's card moved to when its details were corrected, or null. */
export function correctedItemOf(events: readonly StoredEvent[]): string | null {
  let quantity = 0;
  let laterItemId: string | null = null;
  for (const { eventType, payload } of events) {
    if (eventType === "inventory.item.created") quantity = Number(payload.totalQuantity);
    if (eventType !== "inventory.item.adjusted") continue;
    quantity += Number(payload.quantityDelta);
    laterItemId = typeof payload.correctedToItemId === "string" ? payload.correctedToItemId : null;
  }
  // A card that came back to this item since then is this item's again.
  return quantity === 0 ? laterItemId : null;
}
