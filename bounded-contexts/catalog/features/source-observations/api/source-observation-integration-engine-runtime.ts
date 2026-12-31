import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { type JsonValue } from "@chase-sets/primitives/json";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import type { CatalogItemId } from "../../../ids";
import type { CatalogItemServices } from "../../catalog-items/api/runtime";
import type { ProductContentServices } from "../../product-contents/api/runtime";
import type { ReferenceDataServices } from "../../reference-data/api/runtime";
import {
  getSourceObservationDetail,
  summarizeSourceObservationLifecycleImpact,
  summarizeSourceObservationReplayImpact,
  type SourceObservationFilterScope,
} from "../read-model/queries";
import { readProfileLifecycleBlockingJobs } from "../read-model/profile-lifecycle-blocking-jobs";
import {
  getCatalogProviderIntegrationProfileVersion,
  type CatalogProviderIntegrationProfileVersionRecord,
  type CatalogProviderProfileVersionSelector,
} from "./provider-integration-profiles";
import { normalizeCatalogProviderSourceObservation } from "./promotion/provider-source-observation-normalizer";
import { createCatalogIntegrationDryRunProofRegistry } from "./governance/catalog-integration-dry-run-proofs";
import {
  assertCatalogIntegrationProfileUnitAllowed,
  type CatalogIntegrationRolloutControlPolicy,
} from "./governance/catalog-integration-rollout-controls";
import {
  buildCatalogLifecycleImpactReadModel,
  buildCatalogReplayReapplyImpactReadModel,
  toCatalogAdminProfileVersionPointer,
  unitKeyForCatalogProviderProfileVersion,
} from "./governance/catalog-integration-impact-analysis";
import type {
  CatalogAdminReplayReapplyImpactSummaryReadModel,
  CatalogAdminRollbackRetirementImpactSummaryReadModel,
} from "./admin/admin-control-plane-read-model-contracts";
import { CatalogProviderProfileVersionNotFoundError } from "./providers/provider-profile-review";
import { ProviderAdapterRegistry } from "./provider-adapters/registry";
import { resolveCatalogProviderDuplicatePrevention } from "./promotion/provider-duplicate-prevention-resolver";
import type {
  CatalogProviderIntegrationProfileVersionReader,
  SourceObservationIntegrationJobOutcome,
  SourceObservationDuplicatePreventionCandidatePreview,
  CatalogIntegrationEngineServices,
} from "./source-observation-runtime-contracts";
import {
  notEvaluatedDuplicatePreventionPreview,
  duplicatePreventionCandidatePreview,
  buildCatalogIntegrationControlPlaneReadiness,
} from "./governance/catalog-integration-control-plane-readiness";
import { profileSelectorFromScope } from "./source-observation-job-serialization";
import {
  createCatalogDraftFromObservation,
  previewCatalogItemPromotionPlan,
  loadCatalogItemPromotionProfile,
  refreshCatalogItemFromObservation,
  requireCatalogItemPromotionObservation,
  requireCatalogPromotionProfileVersion,
  requirePromotionAssetPorts,
  requireSourceObservationMappingContract,
  resolveDuplicatePreventionReference,
} from "./source-observation-promotion-execution";
import type { SourceObservationProviderImportRuntime } from "./source-observation-provider-import-runtime";

export type SourceObservationIntegrationEngineRuntimeDeps = Readonly<{
  deps: CatalogRuntimeDeps;
  items: CatalogItemServices;
  referenceData: ReferenceDataServices;
  productContents: ProductContentServices | null;
  profileVersions: CatalogProviderIntegrationProfileVersionReader;
  rolloutControlPolicy: CatalogIntegrationRolloutControlPolicy;
  providerAdapterRegistry: ProviderAdapterRegistry;
  dryRunProofRegistry: ReturnType<typeof createCatalogIntegrationDryRunProofRegistry>;
  providerImport: Pick<
    SourceObservationProviderImportRuntime,
    "resolveProviderAdapterImportTargets" | "importProviderAdapterIntegrationTarget"
  >;
}>;

/**
 * Catalog integration engine facet: duplicate-prevention and profile-lifecycle
 * impact previews, control-plane readiness/rollout surfaces, and the two replay
 * entry points the representative-catalog replay harness drives.
 */
export function createSourceObservationIntegrationEngineRuntime({
  deps,
  items,
  referenceData,
  productContents,
  profileVersions,
  rolloutControlPolicy,
  providerAdapterRegistry,
  dryRunProofRegistry,
  providerImport,
}: SourceObservationIntegrationEngineRuntimeDeps) {
  const { resolveProviderAdapterImportTargets, importProviderAdapterIntegrationTarget } = providerImport;

  async function previewDuplicatePreventionCandidates(input: {
    providerKey: string;
    profileVersion: string;
    profileKey?: string | null;
    ingestionUnitKey?: string | null;
    payload: JsonValue;
    observedAt?: string;
  }): Promise<SourceObservationDuplicatePreventionCandidatePreview> {
    const version = getCatalogProviderIntegrationProfileVersion(
      input.providerKey,
      input.profileVersion,
      profileSelectorFromScope(input),
      await profileVersions.listProfileVersions(input.providerKey),
    );
    if (!version) {
      return notEvaluatedDuplicatePreventionPreview(
        `Catalog provider profile version ${input.providerKey}@${input.profileVersion} was not found.`,
      );
    }

    try {
      const contract = requireSourceObservationMappingContract(version);
      const normalization = normalizeCatalogProviderSourceObservation({
        contract,
        payload: input.payload,
        observedAt: input.observedAt ?? new Date(0).toISOString(),
      });
      if (!normalization.observation) {
        return notEvaluatedDuplicatePreventionPreview("Source Observation normalization did not complete.");
      }

      const normalized = requireCatalogItemPromotionObservation(
        normalization.observation.normalized,
        input.providerKey,
      );
      const catalogMapping = await loadCatalogItemPromotionProfile(deps, version.profile);
      // The same expansion or set record a promotion would resolve, read-only.
      const resolvedReference = await resolveDuplicatePreventionReference({
        deps,
        profile: version.profile,
        normalized,
        projectedSetsOnly: true,
      });
      const result = await resolveCatalogProviderDuplicatePrevention({
        db: deps.db,
        profile: version.profile,
        providerKey: input.providerKey,
        externalKey: normalization.observation.externalKey,
        normalized,
        catalog: {
          blueprintId: catalogMapping.blueprintId,
          categoryId: catalogMapping.categoryId,
          fieldIds: catalogMapping.fieldIds,
        },
        ...(resolvedReference ? { resolvedReference } : {}),
      });

      return duplicatePreventionCandidatePreview(result);
    } catch (error) {
      return notEvaluatedDuplicatePreventionPreview(
        error instanceof Error ? error.message : "Duplicate-prevention candidate preview failed.",
      );
    }
  }

  async function previewReplayReapplyImpact(input: {
    providerKey: string;
    profileVersion: string;
    scope: SourceObservationFilterScope;
    context?: EventStoreContext | null;
  }): Promise<CatalogAdminReplayReapplyImpactSummaryReadModel> {
    const version = await requireCatalogImpactProfileVersion(input.providerKey, input.profileVersion);
    const impact = await summarizeSourceObservationReplayImpact(deps.db, {
      ...input.scope,
      provider: version.providerKey,
    });
    const activeJobs = await readProfileLifecycleBlockingJobs(deps.db, {
      providerKey: version.providerKey,
      context: input.context ?? null,
    });

    return buildCatalogReplayReapplyImpactReadModel({
      unitKey: unitKeyForCatalogProviderProfileVersion(version),
      profile: toCatalogAdminProfileVersionPointer(version),
      impact,
      activeJobs,
    });
  }

  async function previewProviderProfileLifecycleImpact(input: {
    providerKey: string;
    profileVersion: string;
    profileKey?: string | null;
    ingestionUnitKey?: string | null;
    operation: CatalogAdminRollbackRetirementImpactSummaryReadModel["operation"];
    context?: EventStoreContext | null;
  }): Promise<CatalogAdminRollbackRetirementImpactSummaryReadModel> {
    const version = await requireCatalogImpactProfileVersion(
      input.providerKey,
      input.profileVersion,
      profileSelectorFromScope(input),
    );
    const [impact, activeJobs] = await Promise.all([
      summarizeSourceObservationLifecycleImpact(deps.db, {
        // As the version is stored: the caller may have written it with spaces or the provider in capitals.
        providerKey: version.providerKey,
        profileVersion: version.profileVersion,
        operation: input.operation,
      }),
      readProfileLifecycleBlockingJobs(deps.db, {
        providerKey: version.providerKey,
        context: input.context ?? null,
      }),
    ]);

    return buildCatalogLifecycleImpactReadModel({
      unitKey: unitKeyForCatalogProviderProfileVersion(version),
      profile: toCatalogAdminProfileVersionPointer(version),
      operation: input.operation,
      impact,
      activeJobs,
    });
  }

  async function requireCatalogImpactProfileVersion(
    providerKey: string,
    profileVersion: string,
    selector?: CatalogProviderProfileVersionSelector | null,
  ): Promise<CatalogProviderIntegrationProfileVersionRecord> {
    // Without a version the lookup would answer with the active one.
    const version =
      profileVersion.trim() &&
      getCatalogProviderIntegrationProfileVersion(
        providerKey,
        profileVersion,
        selector,
        await profileVersions.listProfileVersions(providerKey),
      );
    if (!version) {
      throw new CatalogProviderProfileVersionNotFoundError(providerKey, profileVersion);
    }

    return version;
  }

  const services: CatalogIntegrationEngineServices = {
    previewDuplicatePreventionCandidates,
    previewReplayReapplyImpact,
    previewProviderProfileLifecycleImpact,
    listProfileLifecycleBlockingJobs: (input) => readProfileLifecycleBlockingJobs(deps.db, input),
    getCatalogIntegrationControlPlaneReadiness: async () =>
      buildCatalogIntegrationControlPlaneReadiness(providerAdapterRegistry, dryRunProofRegistry, rolloutControlPolicy),
    getCatalogIntegrationRolloutControls: () => rolloutControlPolicy.snapshot(),
    assertCatalogIntegrationRolloutAllowed: rolloutControlPolicy.assertAllowed,
    importProviderAdapterForReplay: async ({ adapter, profileVersion, scope, context }) => {
      const targets = await resolveProviderAdapterImportTargets(scope, profileVersion);
      const outcomes: SourceObservationIntegrationJobOutcome[] = [];
      for (const target of targets) {
        outcomes.push(
          await importProviderAdapterIntegrationTarget({
            target,
            providerProfile: profileVersion.profile,
            providerProfileVersion: profileVersion,
            context,
            adapterOverride: adapter,
            observedAtForEnvelope: (envelope) => envelope.provenance.fetchedAt,
          }),
        );
      }
      return outcomes;
    },
    reconcilePromotedObservationForReplay: async ({ observationId, context, productAssetSource }) => {
      const observation = await getSourceObservationDetail(deps.db, observationId);
      if (!observation || observation.status !== "promoted" || !observation.promoted_catalog_item_id) {
        throw new Error("Replay reconciliation requires a promoted Catalog Item observation.");
      }
      rolloutControlPolicy.assertAllowed({ capability: "promotion", providerKey: observation.provider_key });
      const normalized = requireCatalogItemPromotionObservation(observation.normalized, observation.provider_key);
      const providerProfileVersion = await requireCatalogPromotionProfileVersion(
        profileVersions,
        observation.provider_key,
        normalized,
      );
      assertCatalogIntegrationProfileUnitAllowed(rolloutControlPolicy, "promotion", providerProfileVersion);
      const providerProfile = providerProfileVersion.profile;
      requirePromotionAssetPorts({ deps, normalized, productAssetSource });
      const catalogItemId = observation.promoted_catalog_item_id as CatalogItemId;
      const planningInput = {
        items,
        referenceData,
        productContents,
        deps,
        catalogItemId,
        normalized,
        providerKey: observation.provider_key,
        externalKey: observation.external_key,
        providerProfile,
        providerProfileVersion,
        catalogMapping: await loadCatalogItemPromotionProfile(deps, providerProfile),
        sourceUpdatedAt: observation.source_updated_at,
        observedAt: observation.observed_at,
        productAssetSource,
        context,
        executeCommands: false,
      } as const;
      const createEvidence = await createCatalogDraftFromObservation(planningInput);
      const refreshEvidence = await refreshCatalogItemFromObservation(planningInput);
      // The plan of a refresh that left the Item's picture as it was, for example one an operator set.
      const kept = await previewCatalogItemPromotionPlan({
        ...planningInput,
        mode: "refresh",
        promoteAsDraft: false,
        picturePlan: "kept",
      });
      return {
        catalogItemId,
        promotionProfileKey: providerProfileVersion.profileKey,
        promotionProfileVersion: providerProfileVersion.profileVersion,
        promotionPlanFingerprints: [
          createEvidence.promotionPlanFingerprint,
          refreshEvidence.promotionPlanFingerprint,
          ...(kept.status === "planned" ? [kept.plan.planFingerprint] : []),
        ],
      };
    },
  };

  return { services };
}
