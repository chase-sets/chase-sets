// Canonical schema-driven product selection logic. A "product selection" is the set of
// dimension -> option choices (e.g. condition, grading company, grade) a buyer or seller
// makes against a catalog item's product schema. This module is the single implementation
// shared by every bounded context that renders or validates a product selection picker
// (inventory item intake, listing creation, import-row resolution) or names the product a
// selection identifies (carts, sell lists, checkout, offers): it is imported both client-side (form state) and server-side (request validation), so it must stay pure -
// no React, no fetch, no environment reads.

export type ProductSelectionApplicabilityClause = Readonly<{
  dimensionId: string;
  optionIds: readonly string[];
}>;

export type ProductSelectionOption = Readonly<{
  optionId: string;
  code?: string;
  label?: string;
  appliesWhen?: readonly ProductSelectionApplicabilityClause[];
}>;

export type ProductSelectionDimension = Readonly<{
  dimensionId: string;
  dimensionName: string;
  required?: boolean;
  appliesWhen?: readonly ProductSelectionApplicabilityClause[];
  allowedOptions: readonly ProductSelectionOption[];
}>;

export type ProductSelectionSchema = Readonly<{
  canonicalDimensionOrder: readonly Readonly<{ dimensionId: string }>[];
  dimensions: readonly ProductSelectionDimension[];
}>;

export type ProductSelectionEntry = Readonly<{
  dimensionId: string;
  optionId: string;
}>;

export type ProductSelectionRecord = Readonly<Record<string, string>>;

/**
 * Orders a schema's dimensions by its canonical dimension order, dropping any dimension
 * referenced by the order that no longer exists on the schema.
 */
export function getOrderedProductSelectionDimensions(schema: ProductSelectionSchema): ProductSelectionDimension[] {
  return schema.canonicalDimensionOrder
    .map((entry) => schema.dimensions.find((dimension) => dimension.dimensionId === entry.dimensionId))
    .filter((dimension): dimension is ProductSelectionDimension => dimension !== undefined);
}

/**
 * A dimension or an option applies when every clause of its `appliesWhen` guard is satisfied
 * by the current selections. Without a guard it always applies.
 */
function applies(
  guarded: Readonly<{ appliesWhen?: readonly ProductSelectionApplicabilityClause[] }>,
  selections: ProductSelectionRecord,
): boolean {
  return (guarded.appliesWhen ?? []).every((clause) => {
    const selectedOptionId = selections[clause.dimensionId];
    return selectedOptionId !== undefined && clause.optionIds.includes(selectedOptionId);
  });
}

/** Whether a dimension is in play (e.g. "condition" only applies when form = raw). */
export function isProductSelectionDimensionActive(
  dimension: ProductSelectionDimension,
  selections: ProductSelectionRecord,
): boolean {
  return applies(dimension, selections);
}

/** The options of a dimension that can be chosen beside the current selections, in schema order. */
export function getApplicableProductSelectionOptions<Option extends ProductSelectionOption>(
  dimension: Readonly<{ allowedOptions: readonly Option[] }>,
  selections: ProductSelectionRecord,
): Option[] {
  return dimension.allowedOptions.filter((option) => applies(option, selections));
}

/**
 * Returns, in canonical order, only the dimensions that are currently active given the
 * supplied selections.
 */
export function getOrderedActiveProductSelectionDimensions(
  schema: ProductSelectionSchema,
  selections: ProductSelectionRecord,
): ProductSelectionDimension[] {
  return getOrderedProductSelectionDimensions(schema).filter((dimension) =>
    isProductSelectionDimensionActive(dimension, selections),
  );
}

/**
 * Repairs a selection record against a schema: drops selections for inactive or unknown
 * dimensions, defaults required active dimensions to their first applicable option, and drops
 * selections that no longer name an applicable option. Safe to call after every field change.
 */
export function normalizeProductSelection(
  schema: ProductSelectionSchema,
  selections: ProductSelectionRecord,
): Record<string, string> {
  const next: Record<string, string> = { ...selections };

  for (const dimension of getOrderedProductSelectionDimensions(schema)) {
    if (!isProductSelectionDimensionActive(dimension, next)) {
      delete next[dimension.dimensionId];
      continue;
    }

    const optionIds = getApplicableProductSelectionOptions(dimension, next).map((option) => option.optionId);
    const selectedOptionId = next[dimension.dimensionId];

    if (selectedOptionId !== undefined && optionIds.includes(selectedOptionId)) {
      continue;
    }

    if (dimension.required && optionIds.length > 0) {
      next[dimension.dimensionId] = optionIds[0]!;
      continue;
    }

    delete next[dimension.dimensionId];
  }

  return next;
}

export function getProductSelectionOptionLabel(option: ProductSelectionOption): string {
  return option.label || option.code || option.optionId;
}

export function productSelectionEntriesToRecord(entries: readonly ProductSelectionEntry[]): Record<string, string> {
  return Object.fromEntries(entries.map((entry) => [entry.dimensionId, entry.optionId]));
}

export function recordToProductSelectionEntries(
  schema: ProductSelectionSchema,
  selections: ProductSelectionRecord,
): ProductSelectionEntry[] {
  return getOrderedProductSelectionDimensions(schema)
    .map((dimension) => {
      const optionId = selections[dimension.dimensionId];
      if (!optionId) {
        return null;
      }

      return { dimensionId: dimension.dimensionId, optionId };
    })
    .filter((entry): entry is ProductSelectionEntry => entry !== null);
}

export type ResolvedProductSelection =
  | Readonly<{ problem: null; productId: string; selection: ProductSelectionEntry[] }>
  | Readonly<{ problem: string }>;

/**
 * Checks a selection against a catalog item's schema and names the product it identifies.
 * Nothing is repaired: a selection that does not fit comes back as a `problem`, for the
 * caller to raise as its own domain error.
 */
export function resolveProductSelection(
  input: Readonly<{
    catalogItemId: string;
    schema: ProductSelectionSchema | null;
    selection: readonly ProductSelectionEntry[];
  }>,
): ResolvedProductSelection {
  const { schema, selection } = input;
  const catalogItemId = input.catalogItemId.trim();
  if (catalogItemId.length === 0) {
    return { problem: "Catalog item id is required." };
  }

  if (!schema || schema.dimensions.length === 0) {
    return selection.length === 0
      ? { problem: null, productId: `${catalogItemId}::`, selection: [] }
      : { problem: "Selected options are not allowed for this catalog item." };
  }

  const problem = findProductSelectionProblem(schema, selection);
  if (problem !== null) {
    return { problem };
  }

  const selections = productSelectionEntriesToRecord(selection);
  return {
    problem: null,
    productId: `${catalogItemId}::${schema.canonicalDimensionOrder
      .map((entry) => `${entry.dimensionId}:${selections[entry.dimensionId] ?? "-"}`)
      .join("|")}`,
    selection: recordToProductSelectionEntries(schema, selections),
  };
}

function findProductSelectionProblem(
  schema: ProductSelectionSchema,
  selection: readonly ProductSelectionEntry[],
): string | null {
  const selections = productSelectionEntriesToRecord(selection);
  if (new Set(selection.map((entry) => entry.dimensionId)).size !== selection.length) {
    return "Selected options may include each dimension at most once.";
  }

  for (const dimension of getOrderedProductSelectionDimensions(schema)) {
    const selectedOptionId = selections[dimension.dimensionId];

    if (!isProductSelectionDimensionActive(dimension, selections)) {
      if (selectedOptionId !== undefined) {
        return "Selected options cannot include inactive dimensions.";
      }
      continue;
    }

    if (selectedOptionId === undefined) {
      if (dimension.required) {
        return `Selected options must include ${dimension.dimensionName}.`;
      }
      continue;
    }

    const selectedOption = dimension.allowedOptions.find((option) => option.optionId === selectedOptionId);
    if (!selectedOption) {
      return `Selected options must use an allowed option for ${dimension.dimensionName}.`;
    }

    if (!applies(selectedOption, selections)) {
      return `Selected options must use an option for ${dimension.dimensionName} that applies to the other options.`;
    }
  }

  return selection.every((entry) => schema.dimensions.some((dimension) => dimension.dimensionId === entry.dimensionId))
    ? null
    : "Selected options cannot include unknown dimensions.";
}

/** Ready-to-render field description for a generic "one select per active dimension" picker UI. */
export type ProductSelectionFieldOption = Readonly<{
  value: string;
  label: string;
}>;

export type ProductSelectionField = Readonly<{
  dimensionId: string;
  label: string;
  value: string;
  options: readonly ProductSelectionFieldOption[];
}>;

/**
 * Projects a schema + current selections into the ordered, active fields a picker UI should
 * render - one entry per active dimension, with its applicable options already label-formatted.
 */
export function toProductSelectionFields(
  schema: ProductSelectionSchema | null | undefined,
  selections: ProductSelectionRecord,
): ProductSelectionField[] {
  if (!schema) {
    return [];
  }

  return getOrderedActiveProductSelectionDimensions(schema, selections).map((dimension) => ({
    dimensionId: dimension.dimensionId,
    label: dimension.dimensionName,
    value: selections[dimension.dimensionId] ?? "",
    options: getApplicableProductSelectionOptions(dimension, selections).map((option) => ({
      value: option.optionId,
      label: getProductSelectionOptionLabel(option),
    })),
  }));
}
