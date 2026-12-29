import { gradingCompanyKey } from "../../domain/grading-company";
import type { CertifiedSlab } from "../../read-model/certified-slabs";
import { classifyInventoryGradedSelection } from "./graded-selection";
import type { InventoryProductSchema, InventorySelectedOptionEntry } from "./versioning";

/**
 * The certification number a file states for a card, when the card's selected options are graded by the same company.
 * The item keeps Catalog's name for that company, so its certificate is always compared under one name.
 */
export function statedCertificationNumber(
  schema: InventoryProductSchema | null,
  selection: readonly InventorySelectedOptionEntry[],
  stated: CertifiedSlab,
): string | null {
  const graded = classifyInventoryGradedSelection(schema, selection);
  return graded.kind === "graded" &&
    graded.gradingCompany &&
    gradingCompanyKey(graded.gradingCompany) === gradingCompanyKey(stated.gradingCompany)
    ? stated.certificationNumber
    : null;
}
