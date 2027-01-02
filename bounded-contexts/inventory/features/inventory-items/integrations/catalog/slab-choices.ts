import type { ProductKey } from "@chase-sets/primitives/catalog-identity";
import { InventoryDomainError } from "../../../../support/runtime-support/common";
import { classifyInventoryGradedSelection } from "./graded-selection";
import {
  createInventoryProductDescriptor,
  getApplicableOptions,
  isDimensionActive,
  selectionEntriesToRecord,
  type InventoryProductDimension,
  type InventoryProductSchema,
  type InventorySelectedOptionEntry,
} from "./versioning";

/** One company and grade a graded card can have, and the exact product it then is. */
export type SlabChoice = Readonly<{
  companyOptionId: string;
  company: string;
  gradeOptionId: string;
  grade: string;
  productId: ProductKey;
  selection: readonly InventorySelectedOptionEntry[];
}>;

const named = (schema: InventoryProductSchema, name: string) =>
  schema.dimensions.filter(({ dimensionName }) => dimensionName === name);

/** Every company and grade that makes a product of the same card, with its other options as they are. */
export function slabChoices(
  catalogItemId: string,
  schema: InventoryProductSchema | null,
  selection: readonly InventorySelectedOptionEntry[],
): SlabChoice[] {
  if (!schema) return [];
  const [companies, grades] = [named(schema, "Grading Company"), named(schema, "Grade")];
  const replaced = new Set([...companies, ...grades].map(({ dimensionId }) => dimensionId));
  const kept = selectionEntriesToRecord(selection.filter(({ dimensionId }) => !replaced.has(dimensionId)));
  const choose = (dimensions: readonly InventoryProductDimension[], options: Record<string, string>) =>
    dimensions
      .filter((dimension) => isDimensionActive(dimension, options))
      .flatMap((dimension) =>
        getApplicableOptions(dimension, options).map(({ optionId }) => ({
          optionId,
          options: { ...options, [dimension.dimensionId]: optionId },
        })),
      );
  return choose(companies, kept).flatMap((company) =>
    choose(grades, company.options).flatMap((grade) => {
      // An option of the card that does not go with this company is left out.
      const fitting = schema.dimensions.filter(
        (dimension) => grade.options[dimension.dimensionId] && isDimensionActive(dimension, grade.options),
      );
      const product = describe(
        catalogItemId,
        schema,
        fitting.map(({ dimensionId }) => ({ dimensionId, optionId: grade.options[dimensionId]! })),
      );
      const graded = product && classifyInventoryGradedSelection(schema, product.selection);
      return graded?.kind === "graded" && graded.gradingCompany && graded.grade
        ? [
            {
              companyOptionId: company.optionId,
              company: graded.gradingCompany,
              gradeOptionId: grade.optionId,
              grade: graded.grade,
              ...product!,
            },
          ]
        : [];
    }),
  );
}

function describe(
  catalogItemId: string,
  productSchema: InventoryProductSchema,
  selection: readonly InventorySelectedOptionEntry[],
) {
  try {
    return createInventoryProductDescriptor({ catalogItemId, productSchema, selection });
  } catch (error) {
    if (error instanceof InventoryDomainError) return null;
    throw error;
  }
}
