import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { reopenChannelSkuLinksForCatalogItem } from "../read-model/store";

/**
 * Inventory's Catalog mirror changed an item's card evidence (its Card Variant or card number).
 * Every channel SKU link the item decided is matched again from the new evidence, so a link or a
 * cached raw Product resolved against the old evidence never reaches managed supply.
 */
export function reopenChannelSkuLinksOnCatalogEvidenceChange(
  db: PgQueryable,
  catalogItemId: string,
  now: string = new Date().toISOString(),
): Promise<number> {
  return reopenChannelSkuLinksForCatalogItem(db, { catalogItemId, now });
}
