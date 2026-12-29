import type { CatalogPrimaryWorkbenchBlockerCategory } from "../api/primary-workbench-admin-contracts";
import type {
  CatalogIntegrationControlPlaneOverview,
  CatalogIntegrationRolloutControl,
  CatalogProviderProfileVersionReview,
} from "./contracts";

export type RolloutStopTarget = Readonly<{ providerKey: string | null; unitKey: string | null }>;

// The blocked controls that cover one provider unit, by the API's own rule
// (catalog-integration-rollout-controls.ts): an empty list or "*" covers
// everything, and a list that names keys covers only those keys.
export function rolloutStopsFor(
  controls: readonly CatalogIntegrationRolloutControl[],
  target: RolloutStopTarget,
): readonly CatalogIntegrationRolloutControl[] {
  return controls.filter(
    (control) =>
      control.status === "blocked" &&
      scopeMatches(control.providerKeys, target.providerKey) &&
      scopeMatches(control.unitKeys, target.unitKey),
  );
}

// The stops a page with this selection reports as its own. With no unit
// selected, a stop that names units counts only when no active unit of the
// selected provider is left open.
export function selectionRolloutStops(
  overview: CatalogIntegrationControlPlaneOverview | null,
  selection: RolloutStopTarget,
  profiles: readonly CatalogProviderProfileVersionReview[],
): readonly CatalogIntegrationRolloutControl[] {
  const controls = overview?.readiness.rolloutControls.controls ?? [];
  if (selection.unitKey) {
    return rolloutStopsFor(controls, selection);
  }
  const unitStops = profiles
    .filter((profile) => profile.active && (!selection.providerKey || profile.providerKey === selection.providerKey))
    .map((profile) =>
      rolloutStopsFor(controls, { providerKey: profile.providerKey, unitKey: profile.ingestionUnitKey }),
    );
  if (unitStops.length > 0 && unitStops.every((stops) => stops.length > 0)) {
    const covering = new Set(unitStops.flat());
    return controls.filter((control) => covering.has(control));
  }
  // With no provider either, a stop on any whole provider still shows.
  return controls.filter(
    (control) =>
      control.status === "blocked" &&
      scopeMatches(control.unitKeys, null) &&
      (!selection.providerKey || scopeMatches(control.providerKeys, selection.providerKey)),
  );
}

export function rolloutStopBlocker(
  control: Pick<CatalogIntegrationRolloutControl, "defaultState">,
): CatalogPrimaryWorkbenchBlockerCategory {
  return control.defaultState === "quarantined" ? "kill-switch-active" : "rollout-disabled";
}

export function isRolloutStopBlocker(blocker: CatalogPrimaryWorkbenchBlockerCategory): boolean {
  return blocker === "kill-switch-active" || blocker === "rollout-disabled";
}

function scopeMatches(scope: readonly string[], value: string | null): boolean {
  if (scope.length === 0 || scope.includes("*")) {
    return true;
  }
  const normalized = value?.trim().toLowerCase();
  return Boolean(normalized && scope.includes(normalized));
}
