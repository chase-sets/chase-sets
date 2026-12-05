import { vi } from "vitest";
import type { CatalogAuthoringEnv } from "../../../support/authoring-support/api";
import type { ProviderRefreshScheduleRecord } from "../../provider-scope-discovery/api/refresh-schedule-store";
import type { SourceObservationRouteServices } from "../api/route";
import {
  controlPlaneOverview,
  sourceObservationListItem,
  sourceObservationScope,
} from "../ui/primary-workbench-test-fixtures";

export const NOW = "2026-07-14T12:00:00.000Z";
export const TCGDEX_UNIT = "tcgdex:pokemon:single-card:source-observation-import";

export function providerActor(): NonNullable<CatalogAuthoringEnv["Variables"]["actor"]> {
  return { permissions: ["catalog.view"], roleKey: "platform-admin", userId: "user-a", membershipId: "membership-a" };
}

export function refreshSchedule(providerKey: string): ProviderRefreshScheduleRecord {
  return {
    providerKey,
    scheduleEnabled: true,
    manualOnly: false,
    creditAware: false,
    intervalMs: 60000,
    paused: false,
    pausedBy: null,
    pausedReason: null,
    pausedAt: null,
    nextRunAt: NOW,
    lastRunStartedAt: NOW,
    lastRunCompletedAt: NOW,
    lastRunStatus: "succeeded",
    lastRunObservationCount: 2,
    lastRunError: null,
    lastRunTriggeredBy: "synthetic",
  };
}

export function readinessUnit(unitKey: string, providerKey: string, profileVersion: string) {
  return {
    unitKey,
    providerKey,
    displayName: unitKey,
    productDomain: "pokemon",
    productForm: "single-card",
    ingestionPurpose: "source-observation-import",
    profileVersion,
    semanticReadiness: "ready",
    credentialReadiness: "ready",
    credentialReadinessState: "configured",
    credentialRequirement: "required",
    credentialDiagnosticCode: null,
    transportReadiness: "ready",
    fixtureValidationStatus: "ready",
    dryRunStatus: "completed",
    observationFacts: 1,
    diagnosticCounts: { info: 0, warning: 0, error: 0 },
    diagnostics: [],
    latestDiagnosticText: null,
    dryRunEvidence: [],
  };
}

export function readiness(units: readonly ReturnType<typeof readinessUnit>[]) {
  const base = controlPlaneOverview().readiness;
  return {
    ...base,
    generatedAt: NOW,
    providerUsage: [],
    rolloutControls: { ...base.rolloutControls, generatedAt: NOW },
    units,
  };
}

export function surfaceServices(overrides: Partial<Record<keyof SourceObservationRouteServices, unknown>> = {}) {
  return {
    listIntegrationScopes: vi.fn(async () => [sourceObservationScope({ provider_key: "tcgdex" })]),
    getCatalogIntegrationControlPlaneReadiness: vi.fn(async () =>
      readiness([readinessUnit(TCGDEX_UNIT, "tcgdex", "2026.06.03")]),
    ),
    listRecentIntegrationJobs: vi.fn(async () => []),
    listActiveIntegrationJobs: vi.fn(async () => []),
    listSourceObservations: vi.fn(async () => ({ items: [sourceObservationListItem()], total: 1 })),
    listCatalogMergeCandidates: vi.fn(async () => ({ items: [], total: 0, count: 0 })),
    ...overrides,
  } as unknown as SourceObservationRouteServices;
}

export function surfacePath(surface: string, location: string): string {
  return `/source-observations/workbench-surfaces/${surface}?${new URLSearchParams({ location })}`;
}
