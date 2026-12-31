import type { CatalogPrimaryWorkbenchValidationEvidenceRow } from "../api/primary-workbench-admin-contracts";
import type { CatalogProviderProfileVersionReview } from "./contracts";
import {
  arrayValue,
  compactMappingSummary,
  expressionSummary,
  recordValue,
  stringArrayValue,
  stringValue,
} from "./primary-workbench-read-model-support";

/** The sections whose mapping rows are shown as evidence of a dry run. */
export type CatalogProviderProfileMappingEvidenceSection = "duplicate-prevention" | "selected-options";

export function profileSectionMappingRows(
  profile: CatalogProviderProfileVersionReview,
  section: CatalogProviderProfileMappingEvidenceSection,
  diagnostics: readonly { path: string; diagnosticText: string; severity: "error" | "warning" }[],
): readonly CatalogPrimaryWorkbenchValidationEvidenceRow[] {
  const profileRecord = recordValue(profile.profile);
  const contractRecord = recordValue(profile.executableMappingContract);
  const rows: CatalogPrimaryWorkbenchValidationEvidenceRow[] = [];

  switch (section) {
    case "selected-options": {
      for (const [referenceIndex, reference] of arrayValue(contractRecord?.externalReferences).entries()) {
        const selectedOptions = recordValue(recordValue(reference)?.selectedOptions);
        for (const [dimensionIndex, dimension] of arrayValue(selectedOptions?.dimensions).entries()) {
          const record = recordValue(dimension);
          addMappingExpressionRow(
            rows,
            `selected-options.${referenceIndex}.${dimensionIndex}`,
            `Selected option: ${stringValue(record?.dimensionKey) ?? `dimension ${dimensionIndex + 1}`}`,
            `executableMappingContract.externalReferences.${referenceIndex}.selectedOptions.dimensions.${dimensionIndex}.providerValue`,
            record?.providerValue,
            diagnostics,
          );
        }
      }
      const selectedOptionMapping = recordValue(profileRecord?.selectedOptionMapping);
      for (const [index, dimension] of arrayValue(selectedOptionMapping?.dimensions).entries()) {
        const record = recordValue(dimension);
        addMappingRecordRow(
          rows,
          `selected-option-mapping.${index}`,
          `Option dimension: ${stringValue(record?.dimensionKey) ?? index + 1}`,
          `profile.selectedOptionMapping.dimensions.${index}`,
          record?.sourcePath ?? record?.providerValuePath ?? record?.optionLookupTableKey,
          diagnostics,
        );
      }
      break;
    }
    case "duplicate-prevention": {
      const duplicatePrevention = recordValue(contractRecord?.duplicatePrevention);
      for (const [index, expression] of arrayValue(duplicatePrevention?.mergeCandidateEvidence).entries()) {
        addMappingExpressionRow(
          rows,
          `duplicate-prevention.mergeCandidateEvidence.${index}`,
          `Merge evidence ${index + 1}`,
          `executableMappingContract.duplicatePrevention.mergeCandidateEvidence.${index}`,
          expression,
          diagnostics,
        );
      }
      for (const [ruleIndex, rule] of arrayValue(duplicatePrevention?.identityRules).entries()) {
        const record = recordValue(rule);
        for (const [evidenceIndex, expression] of arrayValue(record?.evidence).entries()) {
          addMappingExpressionRow(
            rows,
            `duplicate-prevention.identityRules.${ruleIndex}.${evidenceIndex}`,
            `${stringValue(record?.ruleKey) ?? `Rule ${ruleIndex + 1}`} evidence ${evidenceIndex + 1}`,
            `executableMappingContract.duplicatePrevention.identityRules.${ruleIndex}.evidence.${evidenceIndex}`,
            expression,
            diagnostics,
          );
        }
      }
      for (const [index, rule] of arrayValue(recordValue(profileRecord?.duplicatePreventionMapping)?.rules).entries()) {
        const record = recordValue(rule);
        addMappingRecordRow(
          rows,
          `duplicate-prevention.mapping.${index}`,
          `Duplicate rule: ${stringValue(record?.ruleKey) ?? index + 1}`,
          `profile.duplicatePreventionMapping.rules.${index}`,
          record?.sourcePath ?? record?.matchKind,
          diagnostics,
        );
      }
      break;
    }
  }

  return rows;
}

function addMappingExpressionRow(
  rows: CatalogPrimaryWorkbenchValidationEvidenceRow[],
  key: string,
  label: string,
  path: string,
  value: unknown,
  diagnostics: readonly { path: string; diagnosticText: string; severity: "error" | "warning" }[],
): void {
  const expression = recordValue(value);
  if (!expression) {
    return;
  }

  rows.push({
    key,
    label,
    path,
    summary: compactMappingSummary(expressionSummary(expression)),
    owner: stringValue(expression.owner),
    uses: stringArrayValue(expression.uses),
    diagnostics: diagnosticsForPath(diagnostics, path),
  });
}

function addMappingRecordRow(
  rows: CatalogPrimaryWorkbenchValidationEvidenceRow[],
  key: string,
  label: string,
  path: string,
  value: unknown,
  diagnostics: readonly { path: string; diagnosticText: string; severity: "error" | "warning" }[],
): void {
  const summary = value === undefined || value === null ? "" : typeof value === "string" ? value : String(value);
  if (!summary) {
    return;
  }

  rows.push({
    key,
    label,
    path,
    summary: compactMappingSummary(summary),
    owner: null,
    uses: [],
    diagnostics: diagnosticsForPath(diagnostics, path),
  });
}

function diagnosticsForPath(
  diagnostics: readonly { path: string; diagnosticText: string; severity: "error" | "warning" }[],
  path: string,
): CatalogPrimaryWorkbenchValidationEvidenceRow["diagnostics"] {
  return diagnostics.filter((diagnostic) => diagnostic.path === path || diagnostic.path.startsWith(`${path}.`));
}
