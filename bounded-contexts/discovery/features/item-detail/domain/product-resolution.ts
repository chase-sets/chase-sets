import { getApplicableProductSelectionOptions } from "@chase-sets/product-selection";
import type { ProductDimension, ProductSchema } from "../../../support/client-support/contracts";
import { DiscoveryDomainError } from "../../../support/runtime-support/domain-error";

type ProductOptionChoice = ProductDimension["allowedOptions"][number];

export function getOptionLabel(option: ProductOptionChoice): string {
  return option.label || option.code;
}

export function getOrderedDimensionOptions(dimension: ProductDimension): ProductOptionChoice[] {
  if (dimension.valueKind === "ordered") {
    return [...dimension.allowedOptions].sort(
      (left, right) =>
        left.displayOrder - right.displayOrder ||
        getOptionLabel(left).localeCompare(getOptionLabel(right)) ||
        left.optionId.localeCompare(right.optionId),
    );
  }

  if (dimension.valueKind === "numeric") {
    return [...dimension.allowedOptions].sort((left, right) => {
      if (left.numericValue !== null && right.numericValue !== null) {
        const numericDelta = right.numericValue - left.numericValue;
        if (numericDelta !== 0) {
          return numericDelta;
        }
      }

      if (left.numericValue !== null) {
        return -1;
      }

      if (right.numericValue !== null) {
        return 1;
      }

      return (
        left.displayOrder - right.displayOrder ||
        getOptionLabel(left).localeCompare(getOptionLabel(right)) ||
        left.optionId.localeCompare(right.optionId)
      );
    });
  }

  return [...dimension.allowedOptions];
}

export function isDimensionActive(dimension: ProductDimension, selections: Record<string, string>): boolean {
  return dimension.appliesWhen.every((clause) => {
    const selectedOptionId = selections[clause.dimensionId];
    return selectedOptionId !== undefined && clause.optionIds.includes(selectedOptionId);
  });
}

export function getOrderedDimensions(schema: ProductSchema): ProductDimension[] {
  return schema.canonicalDimensionOrder
    .map((order) => schema.dimensions.find((dimension) => dimension.dimensionId === order.dimensionId))
    .filter((dimension): dimension is ProductDimension => dimension !== undefined);
}

export function getOrderedActiveDimensions(
  schema: ProductSchema,
  selections: Record<string, string>,
): ProductDimension[] {
  return getOrderedDimensions(schema).filter((dimension) => isDimensionActive(dimension, selections));
}

/** The first active dimension whose chosen option does not apply beside the other choices. */
function findInapplicableSelection(
  schema: ProductSchema,
  selections: Record<string, string>,
): ProductDimension | undefined {
  return getOrderedActiveDimensions(schema, selections).find((dimension) => {
    const isSelected = (option: ProductOptionChoice) => option.optionId === selections[dimension.dimensionId];
    return (
      dimension.allowedOptions.some(isSelected) &&
      !getApplicableProductSelectionOptions(dimension, selections).some(isSelected)
    );
  });
}

export function normalizeProductSearchOptionsForSchema(
  schema: ProductSchema,
  selections: Record<string, string>,
): Record<string, string> {
  const nextSelections = { ...selections };

  for (const dimension of getOrderedDimensions(schema)) {
    const active = isDimensionActive(dimension, nextSelections);

    if (!active) {
      delete nextSelections[dimension.dimensionId];
      continue;
    }

    const allowedOptionIds = getApplicableProductSelectionOptions(dimension, nextSelections).map(
      (option) => option.optionId,
    );
    const selectedOptionId = nextSelections[dimension.dimensionId];

    if (selectedOptionId !== undefined && allowedOptionIds.includes(selectedOptionId)) {
      continue;
    }

    delete nextSelections[dimension.dimensionId];
  }

  return nextSelections;
}

export function normalizeSelectedOptionssForSchema(
  schema: ProductSchema,
  selections: Record<string, string>,
): Record<string, string> {
  return normalizeProductSearchOptionsForSchema(schema, selections);
}

export function isProductSelectionComplete(schema: ProductSchema, selections: Record<string, string>): boolean {
  const normalizedSelections = normalizeProductSearchOptionsForSchema(schema, selections);

  if (findInapplicableSelection(schema, normalizedSelections)) {
    return false;
  }

  return getOrderedActiveDimensions(schema, normalizedSelections).every((dimension) => {
    if (!dimension.required) {
      return true;
    }

    return normalizedSelections[dimension.dimensionId] !== undefined;
  });
}

export function summarizeSelections(
  schema: ProductSchema,
  selections: Record<string, string>,
): Array<{ dimensionName: string; optionLabel: string }> {
  return getOrderedActiveDimensions(schema, selections)
    .map((dimension) => {
      const selectedOptionId = selections[dimension.dimensionId];
      const selectedOption = dimension.allowedOptions.find((option) => option.optionId === selectedOptionId);

      if (!selectedOption) {
        return null;
      }

      return {
        dimensionName: dimension.dimensionName,
        optionLabel: getOptionLabel(selectedOption),
      };
    })
    .filter((selection): selection is { dimensionName: string; optionLabel: string } => selection !== null);
}

export function createDiscoveryProductDescriptor(
  input: Readonly<{
    catalogItemId: string;
    productSchema: ProductSchema | null;
    selection: readonly { dimensionId: string; optionId: string }[];
  }>,
): Readonly<{
  productId: string;
  selection: { dimensionId: string; optionId: string }[];
}> {
  const catalogItemId = input.catalogItemId.trim();
  if (!catalogItemId) {
    throw new DiscoveryDomainError("Catalog item id is required.");
  }

  if (!input.productSchema || input.productSchema.dimensions.length === 0) {
    if (input.selection.length > 0) {
      throw new DiscoveryDomainError("Selection is not allowed for this catalog item.");
    }

    return {
      productId: `${catalogItemId}::`,
      selection: [],
    };
  }

  const selections = Object.fromEntries(
    input.selection.map((entry) => [entry.dimensionId.trim(), entry.optionId.trim()]),
  );
  const normalizedSelection = normalizeProductSearchOptionsForSchema(input.productSchema, selections);
  const inapplicable =
    findInapplicableSelection(input.productSchema, selections) ??
    findInapplicableSelection(input.productSchema, normalizedSelection);
  if (inapplicable) {
    throw new DiscoveryDomainError(
      `Selection must use an option for ${inapplicable.dimensionName} that applies to the other options.`,
    );
  }

  for (const dimension of getOrderedActiveDimensions(input.productSchema, normalizedSelection)) {
    if (dimension.required && normalizedSelection[dimension.dimensionId] === undefined) {
      throw new DiscoveryDomainError(`Selection must include ${dimension.dimensionName}.`);
    }
  }

  const orderedSelection = getOrderedDimensions(input.productSchema)
    .map((dimension) => {
      const optionId = normalizedSelection[dimension.dimensionId];
      if (!optionId) {
        return null;
      }

      return {
        dimensionId: dimension.dimensionId,
        optionId,
      };
    })
    .filter((entry): entry is { dimensionId: string; optionId: string } => entry !== null);

  return {
    productId: `${catalogItemId}::${input.productSchema.canonicalDimensionOrder
      .map((entry) => `${entry.dimensionId}:${normalizedSelection[entry.dimensionId] ?? "-"}`)
      .join("|")}`,
    selection: orderedSelection,
  };
}
