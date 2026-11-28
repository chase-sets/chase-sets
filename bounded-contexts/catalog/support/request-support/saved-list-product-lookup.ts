import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  resolveCatalogProductSelection,
  type CatalogProductSelection,
  type CatalogProductSelectionResolution,
} from "./product-selection";

type SavedListProductLookupResult = Readonly<{
  availability: CatalogProductSelectionResolution["availability"];
  product: Pick<CatalogProductSelection, "catalogItemId" | "productId" | "selectedOptions"> | null;
}>;

export function createCatalogSavedListProductLookup(db: PgQueryable) {
  return {
    resolveProduct: async (selection: CatalogProductSelection): Promise<SavedListProductLookupResult> => {
      const resolved = await resolveCatalogProductSelection(db, selection);
      return {
        availability: resolved.availability,
        product: resolved.product
          ? {
              catalogItemId: resolved.product.catalogItemId,
              productId: resolved.product.productId,
              selectedOptions: resolved.product.selectedOptions,
            }
          : null,
      };
    },
  };
}
