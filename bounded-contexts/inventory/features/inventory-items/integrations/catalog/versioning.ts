import type { ProductKey } from "@chase-sets/primitives/catalog-identity";
import {
  getApplicableProductSelectionOptions,
  getOrderedProductSelectionDimensions,
  getProductSelectionOptionLabel,
  isProductSelectionDimensionActive,
  normalizeProductSelection,
  productSelectionEntriesToRecord,
  recordToProductSelectionEntries,
  resolveProductSelection,
  toProductSelectionFields,
  type ProductSelectionField,
} from "@chase-sets/product-selection";
import { InventoryDomainError } from "../../../../support/runtime-support/common";

export type InventorySelectedOptionEntry = Readonly<{
  dimensionId: string;
  optionId: string;
}>;

export type InventoryProductApplicabilityClause = Readonly<{
  dimensionId: string;
  optionIds: string[];
}>;

export type InventoryProductOption = Readonly<{
  optionId: string;
  code: string;
  label_i18n?: unknown;
  label: string;
  /** Present only on an option that depends on other dimensions' options. */
  appliesWhen?: InventoryProductApplicabilityClause[];
}>;

export type InventoryProductDimension = Readonly<{
  dimensionId: string;
  dimensionName: string;
  required: boolean;
  appliesWhen: InventoryProductApplicabilityClause[];
  allowedOptions: InventoryProductOption[];
}>;

export type InventoryProductSchema = Readonly<{
  canonicalDimensionOrder: Array<{ dimensionId: string; dimensionName: string }>;
  dimensions: InventoryProductDimension[];
}>;

export type InventoryProductDescriptor = Readonly<{
  productId: ProductKey;
  selection: InventorySelectedOptionEntry[];
}>;

export function toInventoryItemProductSchema(schema: InventoryProductSchema | null): InventoryProductSchema | null {
  return schema;
}

// The dimension-selection algorithm (ordering, appliesWhen activation, normalization, and
// label formatting) is owned by @chase-sets/product-selection - the single implementation
// shared with marketplace's listing picker and inventory's own import-row picker. These
// re-exports keep this module's established names stable for existing consumers.
export const getOptionLabel = getProductSelectionOptionLabel;
export const isDimensionActive = isProductSelectionDimensionActive;
export const getApplicableOptions = getApplicableProductSelectionOptions;
export const getOrderedDimensions = getOrderedProductSelectionDimensions;
export const normalizeSelectedOptionsForSchema = normalizeProductSelection;

export function selectionEntriesToRecord(selection: readonly InventorySelectedOptionEntry[]): Record<string, string> {
  return productSelectionEntriesToRecord(selection);
}

export function recordToSelectionEntries(
  schema: InventoryProductSchema,
  selections: Record<string, string>,
): InventorySelectedOptionEntry[] {
  return recordToProductSelectionEntries(schema, selections);
}

/** Ready-to-render dimension fields for a catalog-item picker UI (search + select + this). */
export function toInventoryProductSelectionFields(
  schema: InventoryProductSchema | null,
  selections: Record<string, string>,
): ProductSelectionField[] {
  return toProductSelectionFields(schema, selections);
}

export function parseSelectedOptionsInput(value: unknown): InventorySelectedOptionEntry[] {
  if (Array.isArray(value)) {
    return value
      .map((entry) => {
        if (
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as Record<string, unknown>).dimensionId === "string" &&
          typeof (entry as Record<string, unknown>).optionId === "string"
        ) {
          return {
            dimensionId: String((entry as Record<string, unknown>).dimensionId),
            optionId: String((entry as Record<string, unknown>).optionId),
          };
        }

        return null;
      })
      .filter((entry): entry is InventorySelectedOptionEntry => entry !== null);
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return [];
    }

    return parseSelectedOptionsInput(JSON.parse(trimmed));
  }

  return [];
}

/** The options stored on a row. One that cannot be read is left out, so the row and the others are still told. */
export function readStoredSelectedOptions(value: unknown): InventorySelectedOptionEntry[] {
  return Array.isArray(value) ? parseSelectedOptionsInput(value) : [];
}

/** What a stored product schema says; null when the schema can't be read. */
export function readStoredSchema<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    // These reads only use stored values, so a wrong shape is the one way they raise a TypeError.
    if (error instanceof TypeError) return null;
    throw error;
  }
}

export function createInventoryProductDescriptor(
  input: Readonly<{
    catalogItemId: string;
    productSchema: InventoryProductSchema | null;
    selection: readonly InventorySelectedOptionEntry[];
  }>,
): InventoryProductDescriptor {
  const product = resolveProductSelection({
    catalogItemId: input.catalogItemId,
    schema: input.productSchema,
    selection: input.selection,
  });
  if (product.problem !== null) {
    throw new InventoryDomainError(product.problem);
  }

  return { productId: product.productId as ProductKey, selection: product.selection };
}

export function summarizeSelectedOptions(
  schema: InventoryProductSchema | null,
  selection: readonly InventorySelectedOptionEntry[],
): string {
  if (!schema || selection.length === 0) {
    return "";
  }

  const selections = selectionEntriesToRecord(selection);

  return getOrderedDimensions(schema)
    .map((dimension) => {
      const optionId = selections[dimension.dimensionId];
      if (!optionId) {
        return null;
      }

      const option = dimension.allowedOptions.find((candidate) => candidate.optionId === optionId);
      if (!option) {
        return null;
      }

      return `${dimension.dimensionName}: ${getOptionLabel(option)}`;
    })
    .filter((entry): entry is string => entry !== null)
    .join(" | ");
}
