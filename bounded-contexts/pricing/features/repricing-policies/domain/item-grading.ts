/** The seller must opt a wrapped copy into a rule. Its contents cannot be graded through the wrapper. */
export const itemGradings = ["graded", "raw", "sealed-wrapper"] as const;
export type ItemGrading = (typeof itemGradings)[number];

/** Older callers distinguish only slabs and loose cards. Trust the canonical Form option, not display text. */
export function productGrading<T extends ItemGrading | null>(productId: string, grading: T): T | "sealed-wrapper" {
  return productId.split("::")[1]?.split("|").includes("dim_seed_form:chc_seed_form_wrapped")
    ? "sealed-wrapper"
    : grading;
}
