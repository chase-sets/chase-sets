import type { DimensionIds } from "../../features/dimensions/api/seed";

// The order also determines the canonical identity of a card variant.
export function cardDimensionRules(dimensions: DimensionIds) {
  const { form } = dimensions;
  const when = (dimension: DimensionIds[string], option: "raw" | "graded") => ({
    dimensionId: dimension.dimensionId,
    required: true,
    allowedOptionIds: dimension.orderedOptionIds,
    appliesWhen: [{ dimensionId: form.dimensionId, optionIds: [form.optionIds[option]] }],
  });

  return [
    { dimensionId: form.dimensionId, required: true, allowedOptionIds: form.orderedOptionIds },
    when(dimensions.condition, "raw"),
    when(dimensions["grading-company"], "graded"),
    when(dimensions.grade, "graded"),
  ];
}
