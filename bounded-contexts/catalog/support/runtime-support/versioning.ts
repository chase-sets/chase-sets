import { assert, hasSameMembers } from "./common";
import type { ProductKey } from "@chase-sets/primitives/catalog-identity";
import type { CatalogItemId, OptionId, DimensionId, SelectedOptionEntry as TypedSelectedOptionEntry } from "../../ids";

export type ProductSelectionEntry = Readonly<{
  dimensionId: string;
  optionId: string;
}>;

export type ProductDescriptor = Readonly<{
  productId: ProductKey;
  selectedOptions: ProductSelectionEntry[];
}>;

export type ProductApplicabilityClause = Readonly<{
  dimensionId: string;
  optionIds: string[];
}>;

export type ProductDimension = Readonly<{
  dimensionId: string;
  required: boolean;
  allowedOptionIds: string[];
  appliesWhen: ProductApplicabilityClause[];
}>;

export type ProductSchema = Readonly<{
  canonicalDimensionOrder: string[];
  dimensions: ProductDimension[];
}>;

export type ProductDimensionRule = Readonly<{
  dimensionId: DimensionId;
  required: boolean;
  allowedOptionIds: readonly OptionId[];
  appliesWhen?: readonly ProductDimensionApplicabilityClause[];
}>;

export type ProductDimensionApplicabilityClause = Readonly<{
  dimensionId: DimensionId;
  optionIds: readonly OptionId[];
}>;

export type ProductDefiningBlueprint = Readonly<{
  dimensionRules: readonly ProductDimensionRule[];
  canonicalDimensionOrder: DimensionId[];
}>;

/** An Option that can be selected only when every clause holds for the rest of the selection. */
export type SelectedOptionApplicability = Readonly<{
  dimensionId: DimensionId;
  optionId: OptionId;
  appliesWhen: readonly ProductDimensionApplicabilityClause[];
}>;

export type ProductResolutionInput = Readonly<{
  catalogItemId: CatalogItemId;
  blueprint: ProductDefiningBlueprint;
  selectedOptions: readonly TypedSelectedOptionEntry[];
  optionApplicability?: readonly SelectedOptionApplicability[];
}>;

export function resolveProduct(input: ProductResolutionInput): ProductDescriptor {
  assert(
    hasSameMembers(
      input.blueprint.dimensionRules.map((rule) => rule.dimensionId),
      input.blueprint.canonicalDimensionOrder,
    ),
    "Product resolution requires a canonical order for every blueprint dimension.",
  );

  const selectionByDimension = new Map<DimensionId, OptionId>();
  for (const { dimensionId, optionId } of input.selectedOptions) {
    assert(!selectionByDimension.has(dimensionId), "Selections may include at most one option per dimension.");
    selectionByDimension.set(dimensionId, optionId);
  }

  for (const dimensionRule of input.blueprint.dimensionRules) {
    const isActive = everyClauseHolds(dimensionRule.appliesWhen ?? [], selectionByDimension);
    const selectedOptionId = selectionByDimension.get(dimensionRule.dimensionId);

    if (!isActive) {
      assert(selectedOptionId === undefined, "Selections cannot include inactive dimensions.");
      continue;
    }

    if (selectedOptionId === undefined) {
      assert(!dimensionRule.required, "Selections must include every required dimension.");
      continue;
    }

    if (dimensionRule.allowedOptionIds.length > 0) {
      assert(
        dimensionRule.allowedOptionIds.includes(selectedOptionId),
        "Selections must use only options allowed by the blueprint.",
      );
    }
  }

  assert(
    input.selectedOptions.every((entry) =>
      input.blueprint.dimensionRules.some((rule) => rule.dimensionId === entry.dimensionId),
    ),
    "Selections cannot include dimensions not defined by the blueprint.",
  );

  for (const applicability of input.optionApplicability ?? []) {
    if (selectionByDimension.get(applicability.dimensionId) === applicability.optionId) {
      assert(
        everyClauseHolds(applicability.appliesWhen, selectionByDimension),
        "Selections must use only options that apply to the other selected options.",
      );
    }
  }

  const keyParts: string[] = [];
  const selectedOptions: ProductSelectionEntry[] = [];
  for (const dimensionId of input.blueprint.canonicalDimensionOrder) {
    const optionId = selectionByDimension.get(dimensionId);
    // Omitted dimensions keep their slot in the key, but are not selections.
    keyParts.push(`${dimensionId}:${optionId ?? "-"}`);
    if (optionId !== undefined) {
      selectedOptions.push({ dimensionId: String(dimensionId), optionId: String(optionId) });
    }
  }

  return {
    productId: `${input.catalogItemId}::${keyParts.join("|")}` as ProductKey,
    selectedOptions,
  };
}

export function toProductSchema(blueprint: ProductDefiningBlueprint): ProductSchema {
  return {
    canonicalDimensionOrder: blueprint.canonicalDimensionOrder.map((dimensionId) => String(dimensionId)),
    dimensions: blueprint.dimensionRules.map((rule) => ({
      dimensionId: String(rule.dimensionId),
      required: rule.required,
      allowedOptionIds: rule.allowedOptionIds.map((optionId) => String(optionId)),
      appliesWhen: (rule.appliesWhen ?? []).map((clause) => ({
        dimensionId: String(clause.dimensionId),
        optionIds: clause.optionIds.map((optionId) => String(optionId)),
      })),
    })),
  };
}

function everyClauseHolds(
  clauses: readonly ProductDimensionApplicabilityClause[],
  selectionByDimension: ReadonlyMap<DimensionId, OptionId>,
): boolean {
  return clauses.every((clause) => {
    const selectedOptionId = selectionByDimension.get(clause.dimensionId);
    return selectedOptionId !== undefined && clause.optionIds.includes(selectedOptionId);
  });
}
