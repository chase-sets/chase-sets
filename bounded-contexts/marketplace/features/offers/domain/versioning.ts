import type { ProductKey } from "@chase-sets/primitives/catalog-identity";
import { resolveProductSelection, type ProductSelectionSchema } from "@chase-sets/product-selection";
import { MarketplaceOfferDomainError } from "./offer-error";

export type MarketplaceVersionSelectedOptionEntry = Readonly<{
  dimensionId: string;
  optionId: string;
}>;

export type MarketplaceVersionSchema = ProductSelectionSchema;

export type MarketplaceProductDescriptor = Readonly<{
  productId: ProductKey;
  selection: MarketplaceVersionSelectedOptionEntry[];
}>;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new MarketplaceOfferDomainError(message);
  }
}

function normalizeRequiredText(value: string, message: string) {
  const normalized = value.trim();
  assert(normalized.length > 0, message);
  return normalized;
}

export function createMarketplaceProductDescriptor(
  input: Readonly<{
    catalogItemId: string;
    productSchema: MarketplaceVersionSchema | null;
    selection: readonly MarketplaceVersionSelectedOptionEntry[];
  }>,
): MarketplaceProductDescriptor {
  const product = resolveProductSelection({
    catalogItemId: input.catalogItemId,
    schema: input.productSchema,
    selection: input.selection.map((entry) => ({
      dimensionId: normalizeRequiredText(entry.dimensionId, "Selected options must include a dimension."),
      optionId: normalizeRequiredText(entry.optionId, "Selected options must include an option."),
    })),
  });
  if (product.problem !== null) {
    throw new MarketplaceOfferDomainError(product.problem);
  }

  return { productId: product.productId as ProductKey, selection: product.selection };
}
