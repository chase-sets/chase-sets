import { catalogSourceObservationsWorkbenchOperationsEnglishTranslations } from "../../ui/localization/locales/en/workbench-operations";
import { observeListProbe } from "./source-observation-list-parity.test-support";

const catalog = Object.fromEntries(
  Object.entries(catalogSourceObservationsWorkbenchOperationsEnglishTranslations).filter(([key]) =>
    key.startsWith("catalog.features.sourceObservations.ui.primaryWorkbench.review."),
  ),
);

export function observeEvidenceProbe(
  binary: string,
  id: string,
  rows: readonly unknown[],
  canManage: boolean,
  labelRows: Readonly<{ contentTypes: readonly unknown[]; inclusionPolicies: readonly unknown[] }> | null,
) {
  return observeListProbe(binary, { id, rows, canManage, labelRows, catalog });
}
