import type {
  CatalogPrimaryWorkbenchBlockerCategory,
  CatalogPrimaryWorkbenchCatalogSyncReadModel,
  CatalogPrimaryWorkbenchCatalogSyncUnitReadModel,
  CatalogPrimaryWorkbenchReadModel,
  CatalogPrimaryWorkbenchRouteContext,
} from "../api/primary-workbench-admin-contracts";
import type {
  CatalogSyncProviderParticipationBlocker,
  CatalogSyncProviderParticipationPreview,
  CatalogSyncProviderParticipationUnit,
} from "../api/catalog-sync-scope-planner";
import type { CatalogIntegrationRolloutControl } from "./contracts";
import { actionStateForBlockers } from "./primary-workbench-read-model-support";
import { isRolloutStopBlocker, rolloutStopBlocker, rolloutStopsFor } from "./primary-workbench-rollout-stops";
import { scopeDisplayLabel } from "./primary-workbench-scope-context";

export function catalogSyncFor(input: {
  canManage: boolean;
  generatedAt: string;
  catalogSyncPreview?: CatalogSyncProviderParticipationPreview | null;
  creditLimitUnitKeys?: readonly string[];
  readinessBlockers: readonly CatalogPrimaryWorkbenchBlockerCategory[];
  rolloutControls?: readonly CatalogIntegrationRolloutControl[];
  routeContext: CatalogPrimaryWorkbenchRouteContext;
  sourceScopeWorkset: CatalogPrimaryWorkbenchReadModel["sourceScopeWorkset"];
}): CatalogPrimaryWorkbenchCatalogSyncReadModel {
  const scope = catalogSyncScope(input.routeContext, input.sourceScopeWorkset);
  const plannedUnits = input.catalogSyncPreview
    ? catalogSyncUnitsFromPreview(input.catalogSyncPreview, input.creditLimitUnitKeys ?? [])
    : input.sourceScopeWorkset.units.map((unit, index) => catalogSyncUnit(unit, index));
  // The planned preview does not ask the rollout controls. The API refuses a
  // stopped unit's import and still runs the others, so the page does the same.
  const stopsByUnit = plannedUnits.map((unit) => rolloutStopsFor(input.rolloutControls ?? [], unit));
  const units = plannedUnits.map((unit, index) => catalogSyncUnitWithStops(unit, stopsByUnit[index] ?? []));
  const initialSelectedUnitKeys = new Set(
    units.flatMap((unit) => (unit.selected && unit.unitKey ? [unit.unitKey] : [])),
  );
  const selectedEligibleUnits = units.filter((unit) => unit.selected && unit.eligibility === "eligible");
  const baseBlockers = catalogSyncBlockers({
    canManage: input.canManage,
    scopeReady: scope.hasConcreteScope && Boolean(scope.productDomain && scope.languageCode),
    selectedEligibleUnitCount: selectedEligibleUnits.length,
    readinessBlockers: input.readinessBlockers,
    stopBlockers: catalogSyncStopBlockers(scope.hasConcreteScope, units, stopsByUnit, input.readinessBlockers),
  });
  const blockers = catalogSyncActionBlockers(baseBlockers, input.catalogSyncPreview);
  const status = catalogSyncStatusFromPreview({
    hasConcreteScope: scope.hasConcreteScope,
    blockers,
    preview: input.catalogSyncPreview,
    hasStoppedUnit: stopsByUnit.some((stops) => stops.length > 0),
    selectedEligibleUnitCount: selectedEligibleUnits.length,
    units,
  });
  const startAllowed =
    blockers.length === 0 &&
    selectedEligibleUnits.length > 0 &&
    (input.catalogSyncPreview ? input.catalogSyncPreview.startAllowed : true);
  const previewStatus = status === "scope-required" ? "blocked" : status;
  const previewBlockers = input.catalogSyncPreview
    ? catalogSyncPreviewBlockers(input.catalogSyncPreview, input.routeContext)
    : blockers.map((blocker) => ({
        code: blocker,
        severity: "error" as const,
        message: blocker,
        providerKey: input.routeContext.providerKey ?? "catalog",
        unitKey: input.routeContext.unitKey,
      }));

  return {
    status,
    generatedAt: input.generatedAt,
    scope,
    preview: {
      previewVersion: "catalog-sync-provider-participation-preview-v1",
      status: previewStatus,
      startAllowed,
      estimate: catalogSyncEstimateForSelection(
        {
          units,
          estimate: input.catalogSyncPreview?.estimate ?? {
            totalEstimatedRequestCount: null,
            estimateState: "estimate-unavailable",
            estimateReason: null,
            creditConsumingProviders: [],
          },
        },
        initialSelectedUnitKeys,
      ),
      explanation:
        input.catalogSyncPreview && !blockers.some(isRolloutStopBlocker)
          ? input.catalogSyncPreview.explanation
          : blockers.length === 0
            ? "Selected provider units can pull Source Observations for this Catalog scope."
            : "Resolve the blocked scope or provider participation before starting the Catalog sync.",
      blockers: previewBlockers,
      units,
    },
    action: {
      key: "scope.sync",
      state:
        blockers.length === 0 && input.catalogSyncPreview && status === "degraded"
          ? "degraded"
          : actionStateForBlockers(blockers, input.canManage ? "available" : "denied"),
      blockers,
      copyKey: blockers.length > 0 ? "catalog.primary.import.blocked" : null,
    },
  };
}

export function catalogSyncEstimateForSelection(
  preview: Pick<CatalogPrimaryWorkbenchCatalogSyncReadModel["preview"], "units" | "estimate">,
  selectedUnitKeys: ReadonlySet<string>,
): CatalogPrimaryWorkbenchCatalogSyncReadModel["preview"]["estimate"] {
  const selectedEligibleUnits = preview.units.filter(
    (unit) => unit.unitKey && selectedUnitKeys.has(unit.unitKey) && unit.eligibility === "eligible",
  );
  const unavailableEstimate = selectedEligibleUnits.find(
    (unit) => unit.estimate?.estimatedRequestCount === null || !unit.estimate,
  );
  const selectedKeys = new Set(selectedEligibleUnits.map((unit) => unit.unitKey));

  return {
    totalEstimatedRequestCount: unavailableEstimate
      ? null
      : selectedEligibleUnits.reduce((total, unit) => total + (unit.estimate?.estimatedRequestCount ?? 0), 0),
    estimateState: unavailableEstimate ? "estimate-unavailable" : "estimated",
    estimateReason: unavailableEstimate?.estimate?.estimateReason ?? null,
    creditConsumingProviders: preview.estimate.creditConsumingProviders
      .map((provider) => ({
        ...provider,
        unitKeys: provider.unitKeys.filter((unitKey) => selectedKeys.has(unitKey)),
      }))
      .filter((provider) => provider.unitKeys.length > 0),
  };
}

function catalogSyncScope(
  routeContext: CatalogPrimaryWorkbenchRouteContext,
  sourceScopeWorkset: CatalogPrimaryWorkbenchReadModel["sourceScopeWorkset"],
): CatalogPrimaryWorkbenchCatalogSyncReadModel["scope"] {
  const routeScope = sourceScopeWorkset.selectedScope.scope;
  const firstUnit = sourceScopeWorkset.units.find((unit) => unit.productDomain && unit.productForm);
  // The reference now names a canonical scope record. The operator's most
  // specific selected id stands in as the scope record id; provider coordinates
  // for it are resolved server-side from accepted Provider Scope Mappings.
  const reference = routeScope.expansionId
    ? { kind: "expansion" as const, scopeRecordId: routeScope.expansionId }
    : routeScope.seriesId
      ? { kind: "series" as const, scopeRecordId: routeScope.seriesId }
      : {
          kind: routeScope.productLineId ? ("product-line" as const) : null,
          scopeRecordId: routeScope.productLineId,
        };

  return {
    scopeVersion: "catalog-sync-scope-v2",
    productDomain: firstUnit?.productDomain ?? null,
    productForm: catalogSyncProductForm(sourceScopeWorkset.units, firstUnit),
    languageCode: routeScope.languageCode,
    reference,
    label: sourceScopeWorkset.selectedScope.hasConcreteScope
      ? scopeDisplayLabel(routeScope)
      : sourceScopeWorkset.selectedScope.label,
    hasConcreteScope: sourceScopeWorkset.selectedScope.hasConcreteScope,
  };
}

// The planner refuses every unit of another form than the scope names. A set
// reference unit describes the set and imports no cards, so its form would hide
// the card units. Where a set's import units have several forms, naming one
// would refuse the others, so the page names none and each keeps its own.
function catalogSyncProductForm(
  units: CatalogPrimaryWorkbenchReadModel["sourceScopeWorkset"]["units"],
  firstUnit: CatalogPrimaryWorkbenchReadModel["sourceScopeWorkset"]["units"][number] | undefined,
): string | null {
  if (!firstUnit || firstUnit.productForm === "set") {
    return null;
  }
  const importForms = new Set(
    units
      .filter(
        (unit) =>
          unit.productDomain === firstUnit.productDomain &&
          unit.unitKey &&
          unitKeySegment(unit.unitKey, 3) === "source-observation-import",
      )
      .map((unit) => unit.productForm),
  );
  return importForms.size > 1 ? null : firstUnit.productForm;
}

function catalogSyncUnit(
  unit: CatalogPrimaryWorkbenchReadModel["sourceScopeWorkset"]["units"][number],
  index: number,
): CatalogPrimaryWorkbenchCatalogSyncUnitReadModel {
  const blocked = !unit.profileReady || unit.state === "blocked" || !unit.unitKey || !unit.importScope;
  const childExecutionScope = unit.unitKey
    ? compactRecord({
        provider: unit.providerKey,
        ingestionUnitKey: unit.unitKey,
        language: unit.commandContext.languageCode,
        productLineId: unit.commandContext.productLineId,
        seriesId: unit.commandContext.seriesId,
        setId: unit.commandContext.expansionId,
        setName: unit.commandContext.expansionName,
      })
    : null;

  return {
    providerKey: unit.providerKey,
    unitKey: unit.unitKey,
    displayName: unit.displayName,
    profileVersion: unit.profileVersion,
    productDomain: unit.productDomain,
    productForm: unit.productForm,
    role: index === 0 ? "primary" : "supplementary",
    requirement: index === 0 ? "required" : "optional",
    selected: !blocked,
    needsCreditLimit: false,
    eligibility: blocked ? "blocked" : "eligible",
    childExecutionScope,
    estimate: null,
    blockers: blocked
      ? [
          {
            code: unit.profileReady ? "catalog-sync-scope-unavailable" : "missing-active-profile",
            severity: "error",
            message: unit.profileReady
              ? "Catalog sync scope is not available for this unit."
              : "Missing active profile.",
          },
        ]
      : [],
  };
}

function catalogSyncUnitWithStops(
  unit: CatalogPrimaryWorkbenchCatalogSyncUnitReadModel,
  stops: readonly CatalogIntegrationRolloutControl[],
): CatalogPrimaryWorkbenchCatalogSyncUnitReadModel {
  if (stops.length === 0) {
    return unit;
  }
  return {
    ...unit,
    selected: false,
    eligibility: "blocked",
    blockers: [
      ...stops.map((stop) => ({
        code: "provider-rollout-blocked",
        severity: "error" as const,
        message: stop.message,
      })),
      ...unit.blockers,
    ],
  };
}

// The sync as a whole is stopped only when stops leave no unit to start. A page
// that lists no unit falls back to the stops of its own selection.
function catalogSyncStopBlockers(
  hasConcreteScope: boolean,
  units: readonly CatalogPrimaryWorkbenchCatalogSyncUnitReadModel[],
  stopsByUnit: readonly (readonly CatalogIntegrationRolloutControl[])[],
  readinessBlockers: readonly CatalogPrimaryWorkbenchBlockerCategory[],
): readonly CatalogPrimaryWorkbenchBlockerCategory[] {
  if (units.length === 0) {
    return readinessBlockers.filter(isRolloutStopBlocker);
  }
  const stopped = hasConcreteScope
    ? units.every((unit) => unit.eligibility === "blocked")
    : stopsByUnit.every((stops) => stops.length > 0);
  return stopped ? stopsByUnit.flat().map(rolloutStopBlocker) : [];
}

function catalogSyncBlockers(input: {
  canManage: boolean;
  scopeReady: boolean;
  selectedEligibleUnitCount: number;
  readinessBlockers: readonly CatalogPrimaryWorkbenchBlockerCategory[];
  stopBlockers: readonly CatalogPrimaryWorkbenchBlockerCategory[];
}): readonly CatalogPrimaryWorkbenchBlockerCategory[] {
  const blockers = new Set<CatalogPrimaryWorkbenchBlockerCategory>();
  if (!input.canManage) {
    blockers.add("permission-denied");
  }
  if (!input.scopeReady) {
    blockers.add("import-scope-required");
  }
  if (input.selectedEligibleUnitCount === 0) {
    blockers.add("unit-selection-required");
  }
  for (const blocker of input.stopBlockers) {
    blockers.add(blocker);
  }
  if (input.readinessBlockers.includes("read-model-unavailable")) {
    blockers.add("read-model-unavailable");
  }

  return [...blockers];
}

function catalogSyncActionBlockers(
  baseBlockers: readonly CatalogPrimaryWorkbenchBlockerCategory[],
  preview: CatalogSyncProviderParticipationPreview | null | undefined,
): readonly CatalogPrimaryWorkbenchBlockerCategory[] {
  const blockers = new Set(baseBlockers);
  if (preview && !preview.startAllowed) {
    blockers.add("import-scope-required");
  }

  return [...blockers];
}

function catalogSyncStatus(
  hasConcreteScope: boolean,
  blockers: readonly CatalogPrimaryWorkbenchBlockerCategory[],
  units: readonly CatalogPrimaryWorkbenchCatalogSyncUnitReadModel[],
): CatalogPrimaryWorkbenchCatalogSyncReadModel["status"] {
  if (!hasConcreteScope) {
    return "scope-required";
  }
  if (blockers.length > 0 && units.every((unit) => unit.eligibility === "blocked")) {
    return "blocked";
  }
  if (blockers.length > 0 || units.some((unit) => unit.eligibility === "blocked")) {
    return "degraded";
  }
  return "ready";
}

function catalogSyncStatusFromPreview(input: {
  hasConcreteScope: boolean;
  blockers: readonly CatalogPrimaryWorkbenchBlockerCategory[];
  hasStoppedUnit: boolean;
  preview: CatalogSyncProviderParticipationPreview | null | undefined;
  selectedEligibleUnitCount: number;
  units: readonly CatalogPrimaryWorkbenchCatalogSyncUnitReadModel[];
}): CatalogPrimaryWorkbenchCatalogSyncReadModel["status"] {
  if (!input.preview) {
    return catalogSyncStatus(input.hasConcreteScope, input.blockers, input.units);
  }
  if (!input.hasConcreteScope) {
    return "scope-required";
  }
  if (input.selectedEligibleUnitCount === 0 || !input.preview.startAllowed) {
    return "blocked";
  }

  return input.preview.status === "ready" && input.hasStoppedUnit ? "degraded" : input.preview.status;
}

function catalogSyncUnitsFromPreview(
  preview: CatalogSyncProviderParticipationPreview,
  creditLimitUnitKeys: readonly string[],
): readonly CatalogPrimaryWorkbenchCatalogSyncUnitReadModel[] {
  return preview.units.map((unit) => ({
    providerKey: unit.providerKey,
    unitKey: unit.unitKey,
    displayName: unit.displayName,
    profileVersion: unit.profileVersion,
    productDomain: unitKeySegment(unit.unitKey, 1),
    productForm: unitKeySegment(unit.unitKey, 2),
    role: catalogSyncRole(unit),
    requirement: unit.requirement,
    selected: unit.selected && !creditLimitUnitKeys.includes(unit.unitKey),
    needsCreditLimit: creditLimitUnitKeys.includes(unit.unitKey),
    eligibility: unit.eligibility === "eligible" ? "eligible" : "blocked",
    childExecutionScope: unit.childExecutionScope ? compactRecord(unit.childExecutionScope) : null,
    estimate: {
      estimateState: unit.estimate.estimateState === "estimated" ? "estimated" : "estimate-unavailable",
      estimatedRequestCount: unit.estimate.estimatedRequestCount,
      estimateReason: unit.estimate.estimateReason,
    },
    blockers: unit.blockers.map((blocker) => ({
      code: blocker.code,
      severity: blocker.severity,
      message: blocker.message,
    })),
  }));
}

function catalogSyncPreviewBlockers(
  preview: CatalogSyncProviderParticipationPreview,
  routeContext: CatalogPrimaryWorkbenchRouteContext,
): CatalogPrimaryWorkbenchCatalogSyncReadModel["preview"]["blockers"] {
  return preview.blockers.map((blocker) => catalogSyncPreviewBlocker(blocker, routeContext));
}

function catalogSyncPreviewBlocker(
  blocker: CatalogSyncProviderParticipationBlocker,
  routeContext: CatalogPrimaryWorkbenchRouteContext,
): CatalogPrimaryWorkbenchCatalogSyncReadModel["preview"]["blockers"][number] {
  return {
    code: blocker.code,
    severity: blocker.severity,
    message: blocker.message,
    providerKey: routeContext.providerKey ?? "catalog",
    unitKey: routeContext.unitKey,
  };
}

function catalogSyncRole(
  unit: CatalogSyncProviderParticipationUnit,
): CatalogPrimaryWorkbenchCatalogSyncUnitReadModel["role"] {
  if (unit.role === "primary-source-observation") {
    return "primary";
  }
  if (unit.role === "reference-data") {
    return "reference";
  }
  return "supplementary";
}

function unitKeySegment(unitKey: string, index: number): string | null {
  return unitKey.split(":")[index] ?? null;
}

function compactRecord(input: Record<string, string | null | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => Boolean(value))) as Record<string, string>;
}
