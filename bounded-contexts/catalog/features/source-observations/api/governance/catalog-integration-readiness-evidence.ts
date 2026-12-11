import type {
  CatalogIntegrationUnitDescriptor,
  ProviderTransportDiagnostic,
  ProviderUsageSnapshot,
} from "../provider-adapters/provider-adapter";
import type { ProviderAdapterRegistry } from "../provider-adapters/registry";
import type { CatalogIntegrationControlPlaneDryRunEvidence } from "../source-observation-runtime-contracts";
import type { CatalogProviderCredentialObservation } from "./catalog-integration-credential-readiness";
import type { CatalogIntegrationDryRunProofRegistry } from "./catalog-integration-dry-run-proofs";
import type {
  CatalogIntegrationRolloutControl,
  CatalogIntegrationRolloutControlPolicy,
  CatalogIntegrationRolloutControlSnapshot,
} from "./catalog-integration-rollout-controls";

type ControlObservation = Pick<CatalogIntegrationRolloutControl, "controlId" | "severity" | "message">;

export type CatalogIntegrationReadinessUnitEvidence = Readonly<{
  descriptor: CatalogIntegrationUnitDescriptor;
  transportDiagnostics: readonly ProviderTransportDiagnostic[];
  credentialReadiness: readonly CatalogProviderCredentialObservation[];
  dryRun: Readonly<{
    diagnostics: readonly Readonly<{
      code: string;
      severity: ProviderTransportDiagnostic["severity"];
      diagnosticText: string;
      unitKey: CatalogIntegrationUnitDescriptor["unitKey"];
    }>[];
    observations: readonly CatalogIntegrationControlPlaneDryRunEvidence[];
  }> | null;
  transport: Readonly<{ allowed: boolean; controls: readonly ControlObservation[] }>;
  optionQueryControls: readonly ControlObservation[];
  importControls: readonly ControlObservation[];
}>;

/**
 * Collect within the caller's existing Catalog provider-work admission. This
 * does not grant admission or start work in a second executor. The synchronous
 * unit projection runs before collecting the next descriptor.
 */
export async function readCatalogIntegrationReadiness<Unit>(
  registry: ProviderAdapterRegistry,
  proofs: CatalogIntegrationDryRunProofRegistry,
  policy: CatalogIntegrationRolloutControlPolicy,
  projectUnit: (evidence: CatalogIntegrationReadinessUnitEvidence) => Unit,
) {
  const units: Unit[] = [];
  const providerUsage: ProviderUsageSnapshot[] = [];
  const rolloutControls = rolloutObservation(policy.snapshot());

  for (const providerKey of registry.listProviderKeys()) {
    const adapter = registry.require(providerKey);
    const [descriptors, diagnostics, credentials, usage] = await Promise.all([
      adapter.listIntegrationUnits(),
      adapter.getTransportDiagnostics(),
      adapter.getCredentialReadiness(),
      adapter.getUsageSnapshot?.() ?? null,
    ]);
    if (usage) providerUsage.push(usageObservation(usage));
    const transportDiagnostics = diagnostics.map(({ code, severity, message, unitKey, retryAfterSeconds }) => ({
      code,
      severity,
      message,
      unitKey,
      retryAfterSeconds,
    }));
    const credentialReadiness = credentials.map(
      ({ unitKey, requirement, state, importBlocking, diagnosticCode, message }) => ({
        unitKey,
        requirement,
        state,
        importBlocking,
        diagnosticCode,
        message,
      }),
    );

    for (const descriptor of descriptors) {
      const { providerKey, unitKey, productDomain, productForm, displayName, ingestionPurpose, profileVersion } =
        descriptor;
      const proof = await proofs.get(unitKey)?.();
      const owner = { providerKey, unitKey };
      const transportControls = policy.decide({ capability: "provider-transport", ...owner }).controls;
      const optionQueryControls = policy.decide({ capability: "provider-option-query", ...owner }).controls;
      const importControls = policy.decide({ capability: "import", ...owner }).controls;
      const transportAllowed = policy.decide({ capability: "provider-transport", ...owner }).allowed;
      units.push(
        projectUnit({
          descriptor: {
            providerKey,
            unitKey,
            productDomain,
            productForm,
            displayName,
            ingestionPurpose,
            profileVersion,
          },
          transportDiagnostics,
          credentialReadiness,
          dryRun: proof
            ? {
                diagnostics: proof.diagnostics.map(({ code, severity, diagnosticText, unitKey }) => ({
                  code,
                  severity,
                  diagnosticText,
                  unitKey,
                })),
                observations: proof.observations.map(({ externalKey, sourceUrl, sourceHash, normalizedFacts }) => ({
                  externalKey,
                  sourceUrl: sourceUrl ?? null,
                  sourceHash: sourceHash ?? null,
                  normalizedFacts,
                })),
              }
            : null,
          transport: { allowed: transportAllowed, controls: transportControls.map(controlObservation) },
          optionQueryControls: optionQueryControls.map(controlObservation),
          importControls: importControls.map(controlObservation),
        }),
      );
    }
  }

  return { generatedAt: new Date().toISOString(), rolloutControls, units, providerUsage };
}

function controlObservation({ controlId, severity, message }: CatalogIntegrationRolloutControl): ControlObservation {
  return { controlId, severity, message };
}

function rolloutObservation({
  generatedAt,
  controls,
}: CatalogIntegrationRolloutControlSnapshot): CatalogIntegrationRolloutControlSnapshot {
  return {
    generatedAt,
    controls: controls.map(
      ({
        controlId,
        defaultState,
        status,
        severity,
        capabilities,
        providerKeys,
        profileKeys,
        unitKeys,
        message,
        auditEventName,
        metricKey,
      }) => ({
        controlId,
        defaultState,
        status,
        severity,
        capabilities,
        providerKeys,
        profileKeys,
        unitKeys,
        message,
        auditEventName,
        metricKey,
      }),
    ),
  };
}

function usageObservation({
  providerKey,
  creditUnit,
  creditState,
  totalCredits,
  remainingCredits,
  usedCredits,
  billingPeriod,
  observedAt,
  attemptedAt,
  attemptState,
  providerUpdatedAt,
  lagCategory,
  diagnosticCode,
  diagnostic,
  freshWithinSeconds,
  unavailableAfterSeconds,
}: ProviderUsageSnapshot): ProviderUsageSnapshot {
  return {
    providerKey,
    creditUnit,
    creditState,
    totalCredits,
    remainingCredits,
    usedCredits,
    ...(billingPeriod === undefined
      ? {}
      : {
          billingPeriod:
            billingPeriod === null
              ? null
              : {
                  startsAt: billingPeriod.startsAt,
                  endsAt: billingPeriod.endsAt,
                  overageCreditsConsumed: billingPeriod.overageCreditsConsumed,
                },
        }),
    observedAt,
    attemptedAt,
    attemptState,
    providerUpdatedAt,
    lagCategory,
    diagnosticCode,
    diagnostic,
    freshWithinSeconds,
    unavailableAfterSeconds,
  };
}
