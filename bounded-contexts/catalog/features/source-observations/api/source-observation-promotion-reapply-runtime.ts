import { ProviderSendStoppedError } from "./providers/provider-send-admission";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgQueryable,
} from "@chase-sets/event-core-postgres";
import { isDurableJobHandoffError } from "@chase-sets/platform-runtime/durable-job-store";
import { createHash } from "node:crypto";
import { acquireSourceObservationTarget, promotionCurrentItem } from "./promotion/source-observation-target-exclusion";
import { trackPromotionProfileAuthority } from "./promotion/promotion-profile-authority";
import { createdByEarlierRevision } from "./promotion/promotion-target-discovery";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import type { CatalogItemId, ReferenceRecordId } from "../../../ids";
import type { CatalogItemServices } from "../../catalog-items/api/runtime";
import type { ProductContentServices } from "../../product-contents/api/runtime";
import { CatalogDomainError } from "../../../support/runtime-support/common";
import type { ReferenceDataServices } from "../../reference-data/api/runtime";
import {
  isLorcanaSetReferenceSourceObservationNormalized,
  isMagicSetReferenceSourceObservationNormalized,
  isOnePieceSetReferenceSourceObservationNormalized,
  isYugiohSetReferenceSourceObservationNormalized,
  type SourceObservationLorcanaSetReferenceNormalized,
  type SourceObservationMagicSetReferenceNormalized,
  type SourceObservationOnePieceSetReferenceNormalized,
  type SourceObservationYugiohSetReferenceNormalized,
  type SourceObservationPromotionProfileEvidence,
  type SourceObservationCommand,
  type SourceObservationRevision,
} from "../domain/domain";
import {
  getSourceObservationDetail,
  listSourceObservationIdsForPromotionValidation,
  listSourceObservationIdsForReapply,
  listSourceObservationIdsForPromotion,
  previewSourceObservationPromotionIds,
  previewSourceObservationReapplyScope,
  previewSourceObservationPromotionScope,
  type SourceObservationDetailRow,
  type SourceObservationFilterScope,
  type SourceObservationPromotionPreview,
  type SourceObservationPromotionPreviewDiagnostic,
  type SourceObservationPromotionValidation,
} from "../read-model/queries";
import { writePromotionAliases } from "./promotion/provider-promotion-alias-writer";
import type { PromotionAliasTargetResolution } from "./promotion/provider-promotion-alias-planner";
import {
  assertCatalogIntegrationProfileUnitAllowed,
  type CatalogIntegrationRolloutControlPolicy,
} from "./governance/catalog-integration-rollout-controls";
import {
  duplicatePreventionStopDiagnostic,
  resolveCatalogProviderDuplicatePrevention,
} from "./promotion/provider-duplicate-prevention-resolver";
import { createCatalogProviderIntegrationProfileVersionStore } from "./providers/provider-integration-profile-store";
import type {
  CatalogProviderIntegrationProfileVersionReader,
  SourceObservationAliasPromotion,
  RepresentativeCatalogProductAssetSource,
  SourceObservationPromotionTargetResult,
  SourceObservationProgressHandler,
  DurableSideEffectRunner,
  BulkSourceObservationPromotionResult,
  BulkSourceObservationPromotionOutcome,
  SourceObservationReapplyProfileMode,
  SourceObservationIntegrationProfileSnapshot,
  BulkSourceObservationReapplyResult,
  BulkSourceObservationReapplyOutcome,
  SourceObservationCommandServices,
  SourceObservationReviewServices,
  PromotionReapplyServices,
} from "./source-observation-runtime-contracts";
import {
  uniqueObservationIds,
  bulkProgress,
  runSourceObservationSideEffectImmediately,
  summarizePromotionOutcomes,
  summarizeReapplyOutcomes,
} from "./source-observation-job-serialization";
import {
  CatalogAssetStorageError,
  capitalize,
  createCatalogDraftFromObservation,
  isPromotableObservationStatus,
  isReviewableObservationStatus,
  loadCatalogItemPromotionProfile,
  previewCatalogItemPromotionPlan,
  referenceDataPromotionEvidence,
  refreshCatalogItemFromObservation,
  requireCatalogItemPromotionObservation,
  requireCatalogPromotionProfileVersion,
  requireCatalogPromotionProfileVersionForReapply,
  requireReferenceDataPromotionProfileVersion,
  requireReferenceDataPromotionProfileVersionForReapply,
  requirePromotionAssetPorts,
  resolveAliasPromotionServices,
  resolveDuplicatePreventionReference,
} from "./source-observation-promotion-execution";
import { resolveReferenceDataPromotionHierarchy } from "./source-observation-promotion-reference-hierarchy";
import { sourceObservationStreamId } from "./source-observation-stream-identity";

// Bounded per-preview validation page: sequential resolver calls, observation-id order.
const PROMOTION_VALIDATION_PAGE_LIMIT = 100;
// Stand-in id for validating a create plan; no Catalog Item is created by a preview.
const PROMOTION_PREVIEW_CREATE_CATALOG_ITEM_ID = "cat_promotion_preview_candidate" as CatalogItemId;

function boundedPreflightDiagnostic(
  observationId: string,
  diagnosticText: string,
): SourceObservationPromotionPreviewDiagnostic {
  return { observationId, code: "runtime-preflight-failed", path: "observation", diagnosticText, blocking: true };
}

type PromotionPreviewReads = Readonly<{
  deps: CatalogRuntimeDeps;
  profileVersions: CatalogProviderIntegrationProfileVersionReader;
}>;

/**
 * A promotion preview's reads on one transaction's client: Catalog rows, event
 * streams and provider profile versions. Profile versions come from the
 * canonical store on that client, as the promotion target exclusion validates
 * them. The event store's pool refuses a connection, so a read that would leave
 * the client fails instead of waiting behind the transaction that holds it. So
 * does `readAll`, whose lock would hold up every append until the transaction
 * ends.
 */
function promotionPreviewReadsOn(deps: CatalogRuntimeDeps, client: PgQueryable): PromotionPreviewReads {
  const eventStore = createPostgresEventStore({
    pool: {
      query: client.query.bind(client),
      connect: () => Promise.reject(new Error("promotion-preview-reads-on-its-transaction")),
    },
  });
  return {
    deps: {
      ...deps,
      db: client,
      checkpointStore: createPostgresProjectionStore({ db: client }),
      eventStore: {
        ...eventStore,
        readAll: () => Promise.reject(new Error("promotion-preview-takes-no-append-lock")),
      },
    },
    profileVersions: createCatalogProviderIntegrationProfileVersionStore(client),
  };
}

export type SourceObservationPromotionReapplyRuntimeDeps = Readonly<{
  deps: CatalogRuntimeDeps;
  items: CatalogItemServices;
  referenceData: ReferenceDataServices;
  productContents: ProductContentServices | null;
  profileVersions: CatalogProviderIntegrationProfileVersionReader;
  rolloutControlPolicy: CatalogIntegrationRolloutControlPolicy;
  aliasPromotion: SourceObservationAliasPromotion | null;
  commandHandler: SourceObservationCommandServices["commandHandler"];
}>;

/**
 * Single-observation review and bulk promote/reapply/reject/defer facets. The
 * bulk promote and reapply entry points and a single review's plan are also the
 * work bodies the bulk-review and integration job runtimes drive, so they are
 * returned alongside the services.
 */
export function createSourceObservationPromotionReapplyRuntime({
  deps,
  items,
  referenceData,
  productContents,
  profileVersions,
  rolloutControlPolicy,
  aliasPromotion,
  commandHandler,
}: SourceObservationPromotionReapplyRuntimeDeps) {
  const aliasPromotionServices = resolveAliasPromotionServices(deps, aliasPromotion);

  /**
   * Write the accepted-alias facts and retractions for a promoted/reapplied
   * observation. The Catalog Item id and Reference Record ids are
   * already resolved here, satisfying the rule that an item-level alias
   * resolves its `catalog_item_id` before a row is written. No-op when alias
   * promotion was not wired (minimal/legacy callers).
   */
  async function promoteAliasesForObservation(input: {
    observationId: string;
    catalogItemId: CatalogItemId;
    referenceRecordIdsByTypeKey: Readonly<Record<string, string>>;
    context: EventStoreContext;
  }): Promise<void> {
    if (!aliasPromotionServices) {
      return;
    }
    const resolution: PromotionAliasTargetResolution = {
      catalogItemId: input.catalogItemId,
      referenceRecordIdsByTypeKey: input.referenceRecordIdsByTypeKey,
    };
    await writePromotionAliases({
      services: aliasPromotionServices,
      observationId: input.observationId,
      resolution,
      context: input.context,
    });
  }

  async function promoteObservationFromRow(input: {
    observation: SourceObservationDetailRow;
    context: EventStoreContext;
    productAssetSource?: RepresentativeCatalogProductAssetSource | null;
    promoteAsDraft?: boolean;
  }): Promise<SourceObservationPromotionTargetResult> {
    if (
      isMagicSetReferenceSourceObservationNormalized(input.observation.normalized) ||
      isLorcanaSetReferenceSourceObservationNormalized(input.observation.normalized) ||
      isOnePieceSetReferenceSourceObservationNormalized(input.observation.normalized) ||
      isYugiohSetReferenceSourceObservationNormalized(input.observation.normalized)
    ) {
      return promoteReferenceObservationFromRow({
        ...input,
        normalized: input.observation.normalized,
      });
    }

    try {
      return await promoteCatalogItemObservationFromRow(input);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "concurrency_conflict") throw error;
      // Another writer was first. Plan once more from what is stored now, so nobody has to ask for it again.
      return promoteCatalogItemObservationFromRow(input).catch((retryError: unknown) => {
        // The record itself changed, so somebody has to look at it first. The conflict says so.
        const recordChanged =
          retryError instanceof Error && retryError.message === "promotion-target-source-projection-outdated";
        throw recordChanged ? error : retryError;
      });
    }
  }

  async function promoteCatalogItemObservationFromRow(input: {
    observation: SourceObservationDetailRow;
    context: EventStoreContext;
    productAssetSource?: RepresentativeCatalogProductAssetSource | null;
    promoteAsDraft?: boolean;
  }): Promise<SourceObservationPromotionTargetResult & SourceObservationPromotionProfileEvidence> {
    const normalized = requireCatalogItemPromotionObservation(
      input.observation.normalized,
      input.observation.provider_key,
    );
    const providerProfileVersion = await requireCatalogPromotionProfileVersion(
      profileVersions,
      input.observation.provider_key,
      normalized,
    );
    assertCatalogIntegrationProfileUnitAllowed(rolloutControlPolicy, "promotion", providerProfileVersion);
    const providerProfile = providerProfileVersion.profile;
    requirePromotionAssetPorts({ deps, normalized, productAssetSource: input.productAssetSource });

    const existingCatalogItemId =
      input.observation.status === "changed" || input.observation.status === "promoted"
        ? (input.observation.promoted_catalog_item_id as CatalogItemId | null)
        : null;
    if ((input.observation.status === "changed" || input.observation.status === "promoted") && !existingCatalogItemId) {
      throw new Error(
        `${capitalize(input.observation.status)} source observation is missing its promoted Catalog Item.`,
      );
    }

    const catalogMapping = await loadCatalogItemPromotionProfile(deps, providerProfile);
    // The expansion or set record this promotion will reference, never one rebuilt from a display name.
    const resolvedReference = !existingCatalogItemId
      ? await resolveDuplicatePreventionReference({ deps, profile: providerProfile, normalized })
      : undefined;
    const duplicatePreventionResult = !existingCatalogItemId
      ? await resolveCatalogProviderDuplicatePrevention({
          db: deps.db,
          profile: providerProfile,
          providerKey: input.observation.provider_key,
          externalKey: input.observation.external_key,
          normalized,
          catalog: {
            blueprintId: catalogMapping.blueprintId,
            categoryId: catalogMapping.categoryId,
            fieldIds: catalogMapping.fieldIds,
          },
          ...(resolvedReference ? { resolvedReference } : {}),
        })
      : null;
    // A disputed or ambiguous target stops here; it never falls through to creating or binding one.
    const duplicatePreventionStop = duplicatePreventionResult
      ? duplicatePreventionStopDiagnostic(duplicatePreventionResult)
      : null;
    if (duplicatePreventionStop) {
      throw new Error(duplicatePreventionStop);
    }
    const reusableCatalogItemId =
      existingCatalogItemId ??
      (duplicatePreventionResult?.status === "matched" ? duplicatePreventionResult.catalogItemId : null);
    const sourceCatalogItemId: CatalogItemId = `cat_source_${createHash("sha256").update(input.observation.observation_id).digest("hex")}`;
    if (!deps.promotionTargetExclusion) throw new Error("promotion-target-exclusion-required");
    const authority = trackPromotionProfileAuthority(profileVersions, providerProfileVersion, (reader) =>
      requireCatalogPromotionProfileVersion(reader, input.observation.provider_key, normalized),
    );
    const targetSession = await acquireSourceObservationTarget({
      deps,
      boundary: deps.promotionTargetExclusion,
      observation: input.observation,
      profileVersions: authority.reader,
      selectedTargetId: reusableCatalogItemId,
      expectedBlueprintId: catalogMapping.blueprintId,
      context: input.context,
      validateAuthority: authority.validate,
    });
    const catalogItemId = targetSession.targetId as CatalogItemId;
    const targetState = targetSession.evidence.items.get(catalogItemId)!;
    const refreshExistingItem =
      targetState.id !== null &&
      (existingCatalogItemId !== null ||
        catalogItemId !== sourceCatalogItemId ||
        createdByEarlierRevision(targetSession.evidence, input.observation.observation_id, catalogItemId));

    const { referenceRecordIdsByTypeKey, ...promotionEvidence } = refreshExistingItem
      ? await refreshCatalogItemFromObservation({
          targetSession,
          currentItem: promotionCurrentItem(targetState),
          items,
          referenceData,
          productContents,
          deps,
          catalogItemId,
          normalized,
          providerKey: input.observation.provider_key,
          externalKey: input.observation.external_key,
          providerProfile,
          providerProfileVersion,
          catalogMapping,
          observedAt: input.observation.observed_at,
          productAssetSource: input.productAssetSource,
          context: input.context,
          promoteAsDraft: input.promoteAsDraft === true,
        })
      : await createCatalogDraftFromObservation({
          targetSession,
          items,
          referenceData,
          productContents,
          deps,
          catalogItemId,
          normalized,
          providerKey: input.observation.provider_key,
          externalKey: input.observation.external_key,
          providerProfile,
          providerProfileVersion,
          catalogMapping,
          observedAt: input.observation.observed_at,
          productAssetSource: input.productAssetSource,
          context: input.context,
          promoteAsDraft: input.promoteAsDraft === true,
        });

    await promoteAliasesForObservation({
      observationId: input.observation.observation_id,
      catalogItemId,
      referenceRecordIdsByTypeKey,
      context: input.context,
    });

    if (input.observation.status !== "promoted") {
      const promotedAt = new Date().toISOString();
      await commandHandler({
        streamId: sourceObservationStreamId(input.observation.observation_id),
        command: {
          type: "PromoteSourceObservation",
          catalogItemId,
          promotedAt,
          ...promotionEvidence,
          appliedRevision: revisionOf(input.observation),
        },
        context: input.context,
      });
    }

    return {
      observationId: input.observation.observation_id,
      catalogItemId,
      ...promotionEvidence,
    };
  }

  async function promoteReferenceObservationFromRow(input: {
    observation: SourceObservationDetailRow;
    normalized:
      | SourceObservationMagicSetReferenceNormalized
      | SourceObservationLorcanaSetReferenceNormalized
      | SourceObservationOnePieceSetReferenceNormalized
      | SourceObservationYugiohSetReferenceNormalized;
    context: EventStoreContext;
  }): Promise<SourceObservationPromotionTargetResult> {
    const providerProfileVersion = await requireReferenceDataPromotionProfileVersion(
      profileVersions,
      input.observation.provider_key,
      input.normalized,
    );
    assertCatalogIntegrationProfileUnitAllowed(rolloutControlPolicy, "promotion", providerProfileVersion);
    const { targetReferenceRecordId } = await resolveReferenceDataPromotionHierarchy({
      deps,
      referenceData,
      profile: providerProfileVersion.profile,
      normalized: input.normalized,
      context: input.context,
    });
    const promotionEvidence = referenceDataPromotionEvidence({
      providerProfileVersion,
      normalized: input.normalized,
      referenceRecordId: targetReferenceRecordId,
    });

    if (input.observation.status !== "promoted") {
      await commandHandler({
        streamId: sourceObservationStreamId(input.observation.observation_id),
        command: {
          type: "PromoteSourceObservationReference",
          referenceRecordId: targetReferenceRecordId,
          promotedAt: new Date().toISOString(),
          ...promotionEvidence,
          appliedRevision: revisionOf(input.observation),
        },
        context: input.context,
      });
    }

    return {
      observationId: input.observation.observation_id,
      catalogItemId: null,
      referenceRecordId: targetReferenceRecordId,
    };
  }

  async function promoteObservationIds(input: {
    observationIds: readonly string[];
    context: EventStoreContext;
    onProgress?: SourceObservationProgressHandler;
    runPromoteObservation?: DurableSideEffectRunner;
    promoteAsDraft?: boolean;
  }): Promise<BulkSourceObservationPromotionResult> {
    rolloutControlPolicy.assertAllowed({ capability: "promotion" });
    const requestedIds = uniqueObservationIds(input.observationIds);
    const outcomes: BulkSourceObservationPromotionOutcome[] = [];
    await input.onProgress?.(bulkProgress(0, requestedIds.length));

    for (const observationId of requestedIds) {
      let currentName: string | null = null;
      const outcomeCountBefore = outcomes.length;
      try {
        const observation = await getSourceObservationDetail(deps.db, observationId);
        currentName = observation?.normalized.name ?? null;

        if (!observation) {
          outcomes.push({
            observationId,
            status: "failed",
            catalogItemId: null,
            reason: "Source observation was not found.",
          });
          continue;
        }
        rolloutControlPolicy.assertAllowed({ capability: "promotion", providerKey: observation.provider_key });

        if (!isPromotableObservationStatus(observation.status)) {
          const recovered = await recoverAlreadyPromotedObservationOutcome(observationId);
          outcomes.push(
            recovered ?? {
              observationId,
              status: "skipped",
              catalogItemId: observation.promoted_catalog_item_id as CatalogItemId | null,
              referenceRecordId: observation.promoted_reference_record_id as ReferenceRecordId | null,
              reason: `Source observation is ${observation.status}.`,
            },
          );
          continue;
        }

        const promoted = await (input.runPromoteObservation ?? runSourceObservationSideEffectImmediately)(() =>
          promoteObservationFromRow({
            observation,
            context: input.context,
            promoteAsDraft: input.promoteAsDraft === true,
          }),
        );
        outcomes.push({
          observationId,
          status: "promoted",
          catalogItemId: promoted.catalogItemId,
          referenceRecordId: promoted.referenceRecordId,
          reason: null,
        });
      } catch (error) {
        if (error instanceof ProviderSendStoppedError) throw error;
        if (isDurableJobHandoffError(error)) {
          throw error;
        }
        const recovered = await recoverAlreadyPromotedObservationOutcome(observationId);
        outcomes.push(
          recovered ?? {
            observationId,
            status: "failed",
            catalogItemId: null,
            reason: error instanceof Error ? error.message : "Promotion failed.",
            ...(error instanceof CatalogAssetStorageError
              ? { diagnosticCode: "asset-processing-failed" as const }
              : {}),
          },
        );
      } finally {
        if (outcomes.length > outcomeCountBefore) {
          const outcome = outcomes[outcomes.length - 1];
          await input.onProgress?.(
            bulkProgress(outcomes.length, requestedIds.length, currentName, outcome?.status ?? null),
          );
        }
      }
    }

    await input.onProgress?.(bulkProgress(requestedIds.length, requestedIds.length, null, null, "completed"));

    return summarizePromotionOutcomes(requestedIds.length, outcomes);
  }

  async function recoverAlreadyPromotedObservationOutcome(
    observationId: string,
  ): Promise<BulkSourceObservationPromotionOutcome | null> {
    const latestObservation = await getSourceObservationDetail(deps.db, observationId);
    if (latestObservation?.status !== "promoted") {
      return null;
    }
    const catalogItemId = latestObservation.promoted_catalog_item_id as CatalogItemId | null;
    const referenceRecordId = latestObservation.promoted_reference_record_id as ReferenceRecordId | null;
    if (!catalogItemId && !referenceRecordId) {
      return null;
    }

    return {
      observationId,
      status: "promoted",
      catalogItemId,
      referenceRecordId,
      reason: null,
    };
  }

  async function reapplyObservationFromRow(input: {
    observation: SourceObservationDetailRow;
    context: EventStoreContext;
    reapplyProfileMode: SourceObservationReapplyProfileMode;
    profileSnapshot?: SourceObservationIntegrationProfileSnapshot | null;
  }): Promise<SourceObservationPromotionTargetResult> {
    if (
      isMagicSetReferenceSourceObservationNormalized(input.observation.normalized) ||
      isLorcanaSetReferenceSourceObservationNormalized(input.observation.normalized) ||
      isOnePieceSetReferenceSourceObservationNormalized(input.observation.normalized) ||
      isYugiohSetReferenceSourceObservationNormalized(input.observation.normalized)
    ) {
      return reapplyReferenceObservationFromRow({
        ...input,
        normalized: input.observation.normalized,
      });
    }

    return reapplyCatalogItemObservationFromRow(input);
  }

  async function reapplyCatalogItemObservationFromRow(input: {
    observation: SourceObservationDetailRow;
    context: EventStoreContext;
    reapplyProfileMode: SourceObservationReapplyProfileMode;
    profileSnapshot?: SourceObservationIntegrationProfileSnapshot | null;
  }): Promise<SourceObservationPromotionTargetResult> {
    const normalized = requireCatalogItemPromotionObservation(
      input.observation.normalized,
      input.observation.provider_key,
    );
    const providerProfileVersion = await requireCatalogPromotionProfileVersionForReapply(
      profileVersions,
      input.observation,
      normalized,
      input.reapplyProfileMode,
      input.profileSnapshot ?? null,
    );
    assertCatalogIntegrationProfileUnitAllowed(rolloutControlPolicy, "reapply", providerProfileVersion);
    const providerProfile = providerProfileVersion.profile;
    requirePromotionAssetPorts({ deps, normalized });

    if (input.observation.status !== "promoted") {
      throw new Error("Only promoted source observations can be reapplied.");
    }

    const catalogItemId = input.observation.promoted_catalog_item_id as CatalogItemId | null;
    if (!catalogItemId) {
      throw new Error("Promoted source observation is missing its Catalog Item.");
    }

    if (!deps.promotionTargetExclusion) throw new Error("promotion-target-exclusion-required");
    const authority = trackPromotionProfileAuthority(profileVersions, providerProfileVersion, (reader) =>
      requireCatalogPromotionProfileVersionForReapply(
        reader,
        input.observation,
        normalized,
        input.reapplyProfileMode,
        input.profileSnapshot ?? null,
      ),
    );
    const catalogMapping = await loadCatalogItemPromotionProfile(deps, providerProfile);
    const targetSession = await acquireSourceObservationTarget({
      deps,
      boundary: deps.promotionTargetExclusion,
      observation: input.observation,
      profileVersions: authority.reader,
      selectedTargetId: catalogItemId,
      expectedBlueprintId: catalogMapping.blueprintId,
      context: input.context,
      validateAuthority: authority.validate,
    });
    const { referenceRecordIdsByTypeKey, ...promotionEvidence } = await refreshCatalogItemFromObservation({
      targetSession,
      currentItem: promotionCurrentItem(targetSession.evidence.items.get(catalogItemId)!),
      items,
      referenceData,
      productContents,
      deps,
      catalogItemId,
      normalized,
      providerKey: input.observation.provider_key,
      externalKey: input.observation.external_key,
      providerProfile,
      providerProfileVersion,
      catalogMapping,
      observedAt: input.observation.observed_at,
      context: input.context,
    });

    await promoteAliasesForObservation({
      observationId: input.observation.observation_id,
      catalogItemId,
      referenceRecordIdsByTypeKey,
      context: input.context,
    });

    await commandHandler({
      streamId: sourceObservationStreamId(input.observation.observation_id),
      command: {
        type: "RecordSourceObservationPromotionPlan",
        catalogItemId,
        ...promotionEvidence,
        appliedRevision: revisionOf(input.observation),
      },
      context: input.context,
    });

    return {
      observationId: input.observation.observation_id,
      catalogItemId,
    };
  }

  async function reapplyReferenceObservationFromRow(input: {
    observation: SourceObservationDetailRow;
    normalized:
      | SourceObservationMagicSetReferenceNormalized
      | SourceObservationLorcanaSetReferenceNormalized
      | SourceObservationOnePieceSetReferenceNormalized
      | SourceObservationYugiohSetReferenceNormalized;
    context: EventStoreContext;
    reapplyProfileMode: SourceObservationReapplyProfileMode;
    profileSnapshot?: SourceObservationIntegrationProfileSnapshot | null;
  }): Promise<SourceObservationPromotionTargetResult> {
    const providerProfileVersion = await requireReferenceDataPromotionProfileVersionForReapply(
      profileVersions,
      input.observation,
      input.normalized,
      input.reapplyProfileMode,
      input.profileSnapshot ?? null,
    );
    assertCatalogIntegrationProfileUnitAllowed(rolloutControlPolicy, "reapply", providerProfileVersion);

    if (input.observation.status !== "promoted") {
      throw new Error("Only promoted source observations can be reapplied.");
    }

    const { targetReferenceRecordId } = await resolveReferenceDataPromotionHierarchy({
      deps,
      referenceData,
      profile: providerProfileVersion.profile,
      normalized: input.normalized,
      context: input.context,
    });
    const promotionEvidence = referenceDataPromotionEvidence({
      providerProfileVersion,
      normalized: input.normalized,
      referenceRecordId: targetReferenceRecordId,
    });

    await commandHandler({
      streamId: sourceObservationStreamId(input.observation.observation_id),
      command: {
        type: "RecordSourceObservationReferencePromotionPlan",
        referenceRecordId: targetReferenceRecordId,
        ...promotionEvidence,
        appliedRevision: revisionOf(input.observation),
      },
      context: input.context,
    });

    return {
      observationId: input.observation.observation_id,
      catalogItemId: null,
      referenceRecordId: targetReferenceRecordId,
    };
  }

  async function reapplyObservationIds(input: {
    observationIds: readonly string[];
    context: EventStoreContext;
    onProgress?: SourceObservationProgressHandler;
    runReapplyObservation?: DurableSideEffectRunner;
    reapplyProfileMode: SourceObservationReapplyProfileMode;
    profileSnapshot?: SourceObservationIntegrationProfileSnapshot | null;
  }): Promise<BulkSourceObservationReapplyResult> {
    rolloutControlPolicy.assertAllowed({ capability: "reapply" });
    const requestedIds = uniqueObservationIds(input.observationIds);
    const outcomes: BulkSourceObservationReapplyOutcome[] = [];
    await input.onProgress?.(bulkProgress(0, requestedIds.length));

    for (const observationId of requestedIds) {
      let currentName: string | null = null;
      const outcomeCountBefore = outcomes.length;
      try {
        const observation = await getSourceObservationDetail(deps.db, observationId);
        currentName = observation?.normalized.name ?? null;

        if (!observation) {
          outcomes.push({
            observationId,
            status: "failed",
            catalogItemId: null,
            reason: "Source observation was not found.",
          });
          continue;
        }
        rolloutControlPolicy.assertAllowed({ capability: "reapply", providerKey: observation.provider_key });

        if (observation.status !== "promoted") {
          outcomes.push({
            observationId,
            status: "skipped",
            catalogItemId: observation.promoted_catalog_item_id as CatalogItemId | null,
            referenceRecordId: observation.promoted_reference_record_id as ReferenceRecordId | null,
            reason: `Source observation is ${observation.status}.`,
          });
          continue;
        }

        const reapplied = await (input.runReapplyObservation ?? runSourceObservationSideEffectImmediately)(() =>
          reapplyObservationFromRow({
            observation,
            context: input.context,
            reapplyProfileMode: input.reapplyProfileMode,
            profileSnapshot: input.profileSnapshot,
          }),
        );
        outcomes.push({
          observationId,
          status: "reapplied",
          catalogItemId: reapplied.catalogItemId,
          referenceRecordId: reapplied.referenceRecordId,
          reason: null,
        });
      } catch (error) {
        if (error instanceof ProviderSendStoppedError) throw error;
        if (isDurableJobHandoffError(error)) {
          throw error;
        }
        outcomes.push({
          observationId,
          status: "failed",
          catalogItemId: null,
          reason: error instanceof Error ? error.message : "Reapply failed.",
        });
      } finally {
        if (outcomes.length > outcomeCountBefore) {
          const outcome = outcomes[outcomes.length - 1];
          await input.onProgress?.(
            bulkProgress(outcomes.length, requestedIds.length, currentName, outcome?.status ?? null),
          );
        }
      }
    }

    await input.onProgress?.(bulkProgress(requestedIds.length, requestedIds.length, null, null, "completed"));

    return summarizeReapplyOutcomes(requestedIds.length, outcomes);
  }

  // What a review will say of an observation, and the command that makes it so.
  // An observation that is missing or already settled needs none. The row can be
  // behind, so the command still decides on the observation's own stream.
  async function planObservationReview(input: {
    action: ObservationReviewAction;
    observationId: string;
    reason: string;
  }): Promise<PlannedObservationReview> {
    const { action, observationId, reason } = input;
    const observation = await getSourceObservationDetail(deps.db, observationId);
    if (!observation) {
      return {
        name: null,
        outcome: failedObservationReview(observationId, "Source observation was not found."),
        command: null,
      };
    }

    const name = observation.normalized.name;
    const catalogItemId = observation.promoted_catalog_item_id as CatalogItemId | null;
    const settled = (words: string): PlannedObservationReview => ({
      name,
      outcome: { observationId, status: "skipped", catalogItemId, reason: words },
      command: null,
    });
    if (action === "reject") {
      return observation.status === "observed"
        ? {
            name,
            outcome: { observationId, status: "rejected", catalogItemId: null, reason: null },
            command: { type: "RejectSourceObservation", reason },
          }
        : settled(`Source observation is already ${observation.status}.`);
    }
    return isReviewableObservationStatus(observation.status)
      ? {
          name,
          outcome: { observationId, status: "deferred", catalogItemId, reason: null },
          command: { type: "DeferSourceObservation", reason, deferredAt: new Date().toISOString() },
        }
      : settled(`Source observation is ${observation.status}.`);
  }

  async function reviewObservationIds(
    action: ObservationReviewAction,
    input: {
      observationIds: readonly string[];
      reason: string;
      context: EventStoreContext;
      onProgress?: SourceObservationProgressHandler;
    },
  ): Promise<BulkSourceObservationPromotionResult> {
    const requestedIds = uniqueObservationIds(input.observationIds);
    const outcomes: BulkSourceObservationPromotionOutcome[] = [];
    await input.onProgress?.(bulkProgress(0, requestedIds.length));

    for (const observationId of requestedIds) {
      let name: string | null = null;
      let outcome: BulkSourceObservationPromotionOutcome;
      try {
        const review = await planObservationReview({ action, observationId, reason: input.reason });
        name = review.name;
        if (review.command) {
          await commandHandler({
            streamId: sourceObservationStreamId(observationId),
            command: review.command,
            context: input.context,
          });
        }
        outcome = review.outcome;
      } catch (error) {
        outcome = failedObservationReview(observationId, observationReviewFailureReason(action, error));
      }
      outcomes.push(outcome);
      await input.onProgress?.(bulkProgress(outcomes.length, requestedIds.length, name, outcome.status));
    }

    await input.onProgress?.(bulkProgress(requestedIds.length, requestedIds.length, null, null, "completed"));

    return summarizePromotionOutcomes(requestedIds.length, outcomes);
  }

  const rejectObservationIds = (input: Parameters<typeof reviewObservationIds>[1]) =>
    reviewObservationIds("reject", input);
  const deferObservationIds = (input: Parameters<typeof reviewObservationIds>[1]) =>
    reviewObservationIds("defer", input);

  // Read-only validation over a bounded page of eligible observations, in
  // observation-id order. Sequential per observation: one resolver call per
  // covered row, no reference creation, no command execution.
  async function validatePromotionSelection(
    selection: Readonly<{ scope: SourceObservationFilterScope } | { observationIds: readonly string[] }>,
    options: Readonly<{ promoteAsDraft?: boolean; validationAfter?: string | null }>,
    reads: PromotionPreviewReads,
  ): Promise<SourceObservationPromotionValidation> {
    const promoteAsDraft = options.promoteAsDraft === true;
    const page = await listSourceObservationIdsForPromotionValidation(reads.deps.db, selection, {
      limit: PROMOTION_VALIDATION_PAGE_LIMIT,
      after: options.validationAfter ?? null,
    });
    const coveredObservationIds = page.slice(0, PROMOTION_VALIDATION_PAGE_LIMIT);
    const coverage = page.length > PROMOTION_VALIDATION_PAGE_LIMIT ? "partial" : "complete";
    const diagnostics: SourceObservationPromotionPreviewDiagnostic[] = [];
    for (const observationId of coveredObservationIds) {
      diagnostics.push(...(await previewObservationDiagnostics(observationId, promoteAsDraft, reads)));
    }

    return {
      promoteAsDraft,
      pageLimit: PROMOTION_VALIDATION_PAGE_LIMIT,
      coveredObservationIds,
      coverage,
      continuation: coverage === "partial" ? (coveredObservationIds.at(-1) ?? null) : null,
      diagnostics,
    };
  }

  async function previewObservationDiagnostics(
    observationId: string,
    promoteAsDraft: boolean,
    { deps: reads, profileVersions: profiles }: PromotionPreviewReads,
  ): Promise<readonly SourceObservationPromotionPreviewDiagnostic[]> {
    try {
      const observation = await getSourceObservationDetail(reads.db, observationId);
      if (!observation) {
        return [boundedPreflightDiagnostic(observationId, "Source observation was not found.")];
      }
      if (
        isMagicSetReferenceSourceObservationNormalized(observation.normalized) ||
        isLorcanaSetReferenceSourceObservationNormalized(observation.normalized) ||
        isOnePieceSetReferenceSourceObservationNormalized(observation.normalized) ||
        isYugiohSetReferenceSourceObservationNormalized(observation.normalized)
      ) {
        // Reference-data promotion writes no Catalog Item, so it has no display identity to validate.
        return [];
      }
      const normalized = requireCatalogItemPromotionObservation(observation.normalized, observation.provider_key);
      const providerProfileVersion = await requireCatalogPromotionProfileVersion(
        profiles,
        observation.provider_key,
        normalized,
      );
      const providerProfile = providerProfileVersion.profile;
      const existingCatalogItemId =
        observation.status === "changed" || observation.status === "promoted"
          ? (observation.promoted_catalog_item_id as CatalogItemId | null)
          : null;
      const catalogMapping = await loadCatalogItemPromotionProfile(reads, providerProfile);
      // The same expansion or set record the promotion resolves, so the preview blocks what the apply blocks.
      const resolvedReference = !existingCatalogItemId
        ? await resolveDuplicatePreventionReference({
            deps: reads,
            profile: providerProfile,
            normalized,
            projectedSetsOnly: true,
          })
        : undefined;
      const duplicatePreventionResult = !existingCatalogItemId
        ? await resolveCatalogProviderDuplicatePrevention({
            db: reads.db,
            profile: providerProfile,
            providerKey: observation.provider_key,
            externalKey: observation.external_key,
            normalized,
            catalog: {
              blueprintId: catalogMapping.blueprintId,
              categoryId: catalogMapping.categoryId,
              fieldIds: catalogMapping.fieldIds,
            },
            ...(resolvedReference ? { resolvedReference } : {}),
          })
        : null;
      const duplicatePreventionStop = duplicatePreventionResult
        ? duplicatePreventionStopDiagnostic(duplicatePreventionResult)
        : null;
      if (duplicatePreventionStop) {
        return [
          {
            observationId,
            code: "ambiguous-duplicate-candidates",
            path: "duplicatePrevention",
            diagnosticText: duplicatePreventionStop,
            blocking: true,
          },
        ];
      }
      const reusableCatalogItemId =
        existingCatalogItemId ??
        (duplicatePreventionResult?.status === "matched" ? duplicatePreventionResult.catalogItemId : null);
      const plan = await previewCatalogItemPromotionPlan({
        deps: reads,
        catalogItemId: reusableCatalogItemId ?? PROMOTION_PREVIEW_CREATE_CATALOG_ITEM_ID,
        mode: reusableCatalogItemId ? "refresh" : "create",
        normalized,
        providerKey: observation.provider_key,
        externalKey: observation.external_key,
        providerProfile,
        providerProfileVersion,
        catalogMapping,
        promoteAsDraft,
        projectedSetsOnly: true,
      });
      return plan.diagnostics.map((diagnostic) => ({
        observationId,
        code: diagnostic.code,
        path: diagnostic.path,
        diagnosticText: diagnostic.diagnosticText,
        blocking: plan.status === "blocked",
        ...(diagnostic.displayIdentity ? { displayIdentity: diagnostic.displayIdentity } : {}),
      }));
    } catch {
      // Bounded class only: provider bodies and exception text never enter the preview.
      return [boundedPreflightDiagnostic(observationId, "Promotion preflight could not validate this observation.")];
    }
  }

  async function previewPromotionSelection(
    selection: Readonly<{ scope: SourceObservationFilterScope } | { observationIds: readonly string[] }>,
    options: Readonly<{ promoteAsDraft?: boolean; validationAfter?: string | null }>,
    db: PgQueryable = deps.db,
  ): Promise<SourceObservationPromotionPreview> {
    // An admission passes its transaction's client, and then every read the
    // preview makes goes through that client: the preview it checks is one
    // snapshot, and it never waits on the pool for a second connection while
    // the admission holds the first. Ordinary previews keep the pooled readers.
    const reads = db === deps.db ? { deps, profileVersions } : promotionPreviewReadsOn(deps, db);
    const scopePreview =
      "observationIds" in selection
        ? await previewSourceObservationPromotionIds(db, selection.observationIds)
        : await previewSourceObservationPromotionScope(db, selection.scope);
    return { ...scopePreview, validation: await validatePromotionSelection(selection, options, reads) };
  }

  const services: SourceObservationReviewServices & PromotionReapplyServices = {
    promoteObservation: async ({ observationId, context, productAssetSource, promoteAsDraft }) => {
      const observation = await getSourceObservationDetail(deps.db, observationId);
      if (!observation) {
        throw new Error("Source observation was not found.");
      }
      rolloutControlPolicy.assertAllowed({ capability: "promotion", providerKey: observation.provider_key });

      if (!isPromotableObservationStatus(observation.status)) {
        const recovered = await recoverAlreadyPromotedObservationOutcome(observationId);
        if (recovered?.catalogItemId) {
          return {
            observationId,
            catalogItemId: recovered.catalogItemId as CatalogItemId,
          };
        }
        throw new Error("Only observed or changed source observations can be promoted.");
      }

      try {
        const promoted = await promoteObservationFromRow({
          observation,
          context,
          productAssetSource,
          promoteAsDraft: promoteAsDraft === true,
        });
        return {
          observationId: promoted.observationId,
          catalogItemId: promoted.catalogItemId,
          ...(promoted.referenceRecordId ? { referenceRecordId: promoted.referenceRecordId } : {}),
        };
      } catch (error) {
        if (error instanceof ProviderSendStoppedError) throw error;
        const recovered = await recoverAlreadyPromotedObservationOutcome(observationId);
        if (recovered?.catalogItemId) {
          return {
            observationId,
            catalogItemId: recovered.catalogItemId as CatalogItemId,
          };
        }
        throw error;
      }
    },
    promoteObservations: promoteObservationIds,
    previewPromoteObservations: async ({ observationIds, promoteAsDraft, validationAfter }) =>
      previewPromotionSelection({ observationIds }, { promoteAsDraft, validationAfter }),
    previewPromoteObservationScope: async ({ scope, promoteAsDraft, validationAfter }) =>
      previewPromotionSelection({ scope }, { promoteAsDraft, validationAfter }),
    promoteObservationScope: async ({ scope, context, onProgress, promoteAsDraft }) => {
      const observationIds = await listSourceObservationIdsForPromotion(deps.db, scope);
      return promoteObservationIds({
        observationIds,
        context,
        onProgress,
        promoteAsDraft,
      });
    },
    previewReapplyObservationScope: async ({ scope }) => previewSourceObservationReapplyScope(deps.db, scope),
    reapplyObservations: reapplyObservationIds,
    reapplyObservationScope: async ({ scope, context, onProgress }) => {
      const observationIds = await listSourceObservationIdsForReapply(deps.db, scope);
      return reapplyObservationIds({
        observationIds,
        context,
        onProgress,
        reapplyProfileMode: "current-active-profile",
      });
    },
    rejectObservations: rejectObservationIds,
    rejectObservationScope: async ({ scope, reason, context, onProgress }) => {
      const observationIds = await listSourceObservationIdsForPromotion(deps.db, scope);
      return rejectObservationIds({
        observationIds,
        reason,
        context,
        onProgress,
      });
    },
    deferObservations: deferObservationIds,
    deferObservationScope: async ({ scope, reason, context, onProgress }) => {
      const observationIds = await listSourceObservationIdsForPromotion(deps.db, scope);
      return deferObservationIds({
        observationIds,
        reason,
        context,
        onProgress,
      });
    },
    rejectObservation: async ({ observationId, reason, context }) => {
      await commandHandler({
        streamId: sourceObservationStreamId(observationId),
        command: {
          type: "RejectSourceObservation",
          reason,
        },
        context,
      });
      return { observationId, status: "rejected" };
    },
  };

  return {
    services,
    previewPromotionSelection,
    promoteObservationIds,
    reapplyObservationIds,
    planObservationReview,
  };
}

export type ObservationReviewAction = "reject" | "defer";

export type PlannedObservationReview = Readonly<{
  name: string | null;
  outcome: BulkSourceObservationPromotionOutcome;
  command: SourceObservationCommand | null;
}>;

function revisionOf(observation: SourceObservationDetailRow): SourceObservationRevision {
  return {
    sourceRecordHash: observation.source_record_hash,
    sourceProfileKey: observation.source_profile_key,
    sourceProfileVersion: observation.source_profile_version,
    sourceMappingFingerprint: observation.source_mapping_fingerprint,
  };
}

function failedObservationReview(observationId: string, reason: string): BulkSourceObservationPromotionOutcome {
  return { observationId, status: "failed", catalogItemId: null, reason };
}

/** Catalog's own refusals are written for people. Any other error is told in fixed words. */
export function observationReviewFailureReason(action: ObservationReviewAction, error: unknown): string {
  return error instanceof CatalogDomainError && !error.message.startsWith("Unhandled variant: ")
    ? error.message
    : action === "reject"
      ? "Rejection failed."
      : "Deferral failed.";
}

export type SourceObservationPromotionReapplyRuntime = ReturnType<
  typeof createSourceObservationPromotionReapplyRuntime
>;
