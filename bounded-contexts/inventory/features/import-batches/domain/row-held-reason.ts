import type { ChannelSkuHeldReason } from "../../channel-sku-links/domain/seller-copy";

/**
 * Why an import row waits on something outside the row, as a closed code a screen counts and
 * links from; never message text. `tcgplayer_listing_review`: the row's TCGplayer listing is held
 * until the seller answers it, or it resolves, in their TCGplayer listing review.
 */
export const INVENTORY_IMPORT_ROW_HELD_REASONS = ["tcgplayer_listing_review"] as const;

export type InventoryImportRowHeldReason = (typeof INVENTORY_IMPORT_ROW_HELD_REASONS)[number];

/**
 * The row's held reason from its channel SKU hold, decided with it. A listing matched to another
 * product is corrected on the row itself, so it stays an ordinary row error.
 */
export function importRowHeldReason(hold: ChannelSkuHeldReason | null): InventoryImportRowHeldReason | null {
  if (hold === null || hold === "linked-elsewhere") return null;
  return "tcgplayer_listing_review";
}

/** A stored value read back: only a known code, anything else none. */
export function readImportRowHeldReason(value: unknown): InventoryImportRowHeldReason | null {
  return INVENTORY_IMPORT_ROW_HELD_REASONS.find((reason) => reason === value) ?? null;
}
