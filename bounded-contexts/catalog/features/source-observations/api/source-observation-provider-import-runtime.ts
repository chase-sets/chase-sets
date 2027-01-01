import { isDeepStrictEqual } from "node:util";
import { bindProviderAdapter } from "./providers/provider-send-runtime";
import { ProviderSendStoppedError } from "./providers/provider-send-admission";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { isDurableJobHandoffError } from "@chase-sets/platform-runtime/durable-job-store";
import { toJsonValue, type JsonValue } from "@chase-sets/primitives/json";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import { CatalogDomainError } from "../../../support/runtime-support/common";
import type { CatalogItemServices } from "../../catalog-items/api/runtime";
import type { ReferenceDataServices } from "../../reference-data/api/runtime";
import { isPokemonCardSourceObservationNormalized } from "../domain/domain";
import { listSourceObservationsRecordedBySyncRun, type SyncRunRecordedObservationRow } from "../read-model/queries";
import { type TcgdexObservationPayload } from "./providers/tcgdex-client";
import { ingestTcgdexAliasCandidates } from "./providers/tcgdex-alias-intake";
import {
  catalogProviderProfileVersionIngestionUnitKey,
  type CatalogProviderIntegrationProfile,
  type CatalogProviderIntegrationProfileVersionRecord,
} from "./provider-integration-profiles";
import {
  catalogProviderSourceMappingFingerprint,
  requireCatalogProviderSourceObservation,
} from "./promotion/provider-source-observation-normalizer";
import { ProviderAdapterRegistry } from "./provider-adapters/registry";
import { createTcgdexProviderAdapter } from "./provider-adapters/tcgdex";
import { createTcgplayerProviderAdapter } from "./provider-adapters/tcgplayer";
import type {
  ProviderAdapter,
  ProviderImportPlan,
  ProviderPayloadEnvelope,
} from "./provider-adapters/provider-adapter";
import {
  listCatalogProviderIntegrationOptionsFromProfiles,
  type CatalogProviderIntegrationOption,
} from "./providers/provider-option-query-resolver";
import type {
  SourceObservationAliasCandidateSink,
  SourceObservationIntegrationJobOutcome,
  SourceObservationRecordInput,
  DurableSideEffectRunner,
  SourceObservationIntegrationJobScope,
  ProviderAdapterIntegrationImportTarget,
  ProviderIntegrationImportTargetOptionScope,
  SourceObservationIntegrationImportPreviewTarget,
  ProviderAdapterImportProgress,
  SourceObservationCommandServices,
} from "./source-observation-runtime-contracts";
import { tcgdexExpansionOptionRecord, tcgplayerSetNameOptionRecord } from "./providers/provider-option-queries";
import {
  SourceObservationJobCancelledError,
  integrationImportPreviewTargetFromPlan,
  providerUsageEvidenceFromImportPlan,
} from "./source-observation-job-serialization";
import {
  prepareProviderAdapterSourceObservationPayload,
  requireSourceObservationMappingContract,
} from "./source-observation-promotion-execution";
import { ensurePokemonReferenceHierarchy } from "./source-observation-promotion-reference-hierarchy";
import { sourceObservationStreamId } from "./source-observation-stream-identity";
import type { CatalogMergeCandidateMatchExclusion } from "./promotion/catalog-merge-candidate-matcher";
import type {
  ReviewedCatalogItemReferenceRefresh,
  SourceObservationMergeCandidateRuntime,
} from "./source-observation-merge-candidate-runtime";

export type SourceObservationProviderImportRuntimeDeps = Readonly<{
  deps: CatalogRuntimeDeps;
  items: CatalogItemServices;
  referenceData: ReferenceDataServices;
  aliasCandidateSink: SourceObservationAliasCandidateSink;
  commandHandler: SourceObservationCommandServices["commandHandler"];
  providerAdapterRegistry: ProviderAdapterRegistry;
  mergeCandidates: Pick<
    SourceObservationMergeCandidateRuntime,
    "persistCatalogMergeCandidatesFromObservations" | "sourceObservationRecordToCandidateRow"
  >;
}>;

// The comparison `decideSourceObservation` makes before it calls a record a refresh of the same revision,
// and the mapped facts themselves: a release between two attempts may map the same source record differently.
function isSameSourceRevision(
  recorded: SyncRunRecordedObservationRow,
  observation: SourceObservationRecordInput,
): boolean {
  return (
    recorded.source_record_hash === observation.sourceRecordHash &&
    timestampMs(recorded.source_updated_at) === timestampMs(observation.sourceUpdatedAt) &&
    recorded.source_profile_key === observation.sourceProfileKey.trim().toLowerCase() &&
    recorded.source_profile_version === observation.sourceProfileVersion.trim() &&
    recorded.source_mapping_fingerprint === observation.sourceMappingFingerprint.trim() &&
    isDeepStrictEqual(recorded.normalized, JSON.parse(JSON.stringify(observation.normalized)))
  );
}

function timestampMs(value: string | null | undefined): number | null {
  return value ? Date.parse(value) : null;
}

export async function linkReviewedCatalogItemReferences(input: {
  items: CatalogItemServices;
  refresh: ReviewedCatalogItemReferenceRefresh;
  context: EventStoreContext;
  signal?: AbortSignal | undefined;
  /** Told at once, because a later link can be refused and the rest tried again. */
  onLinked?: () => void;
}): Promise<Readonly<{ linked: number; alreadyLinked: number; refused: number }>> {
  let linked = 0;
  let alreadyLinked = 0;
  let refused = 0;
  let expectedVersion = input.refresh.expectedVersion;
  for (const reference of input.refresh.references) {
    input.signal?.throwIfAborted();
    try {
      const result = await input.items.commandHandler({
        streamId: `catalog.item-${input.refresh.catalogItemId}`,
        command: {
          type: "LinkExternalCatalogItemReference",
          providerKey: reference.providerKey,
          externalKey: reference.externalKey,
        },
        context: input.context,
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
      });
      if (result.newEvents.length > 0) {
        linked += 1;
        input.onLinked?.();
        if (expectedVersion !== undefined) expectedVersion = result.version;
      } else {
        // Nothing was written, so nothing checked the version: the Item may have changed since.
        alreadyLinked += 1;
      }
    } catch (error) {
      if (!(error instanceof CatalogDomainError)) throw error;
      refused += 1;
    }
  }
  return { linked, alreadyLinked, refused };
}

/**
 * Provider-adapter import: resolve the import targets a profile version covers,
 * fetch and normalize each target through its executable mapping contract, and
 * record the resulting Source Observations plus their merge candidates and
 * alias candidates. Driven by both the integration-job turns and the
 * representative-catalog replay engine.
 */
export function createSourceObservationProviderImportRuntime({
  deps,
  items,
  referenceData,
  aliasCandidateSink,
  commandHandler,
  providerAdapterRegistry,
  mergeCandidates,
}: SourceObservationProviderImportRuntimeDeps) {
  const { persistCatalogMergeCandidatesFromObservations, sourceObservationRecordToCandidateRow } = mergeCandidates;

  async function recordObservation(observation: SourceObservationRecordInput, context: EventStoreContext) {
    await commandHandler({
      streamId: sourceObservationStreamId(observation.observationId),
      command: {
        type: "RecordSourceObservation",
        ...observation,
      },
      context,
    });
  }

  // A worker that takes over an interrupted import fetches the whole target again. Recording the
  // same facts again for the same run changes nothing, and on a large set it can use up the time
  // the next worker has, so the import would never finish. The rows come from the projection: one
  // that is not there yet is only recorded again. One that is behind can hide a card the last attempt
  // changed just before it stopped; the next import of the set records that card.
  async function observationsAlreadyRecordedBy(
    syncRunId: string | null | undefined,
    providerKey: string,
  ): Promise<Map<string, SyncRunRecordedObservationRow>> {
    const runId = syncRunId?.trim();
    if (!runId) return new Map();
    const rows = await listSourceObservationsRecordedBySyncRun(deps.db, { syncRunId: runId, providerKey });
    return new Map(rows.map((row) => [row.observation_id, row]));
  }

  async function resolveProviderAdapterImportTargets(
    scope: SourceObservationIntegrationJobScope,
    providerProfileVersion: CatalogProviderIntegrationProfileVersionRecord,
    onWaiting?: () => void | Promise<void>,
  ): Promise<readonly ProviderAdapterIntegrationImportTarget[]> {
    const languageCode = scope.language || "en";
    const providerProfile = providerProfileVersion.profile;
    const unitKey = catalogProviderProfileVersionIngestionUnitKey(providerProfileVersion);
    const productId = scope.productId || null;
    if (productId) {
      if (providerProfile.supportedScopes.includes("product")) {
        return [
          {
            targetId: `product:${productId}`,
            name: `Product ${productId}`,
            scopeKey: "product",
            values: { productId, productName: `Product ${productId}`, languageCode },
            languageCode,
          },
        ];
      }

      if (providerProfile.normalizedObservationMapping.kind.endsWith("sealed-product")) {
        return [
          {
            targetId: `sealed:${productId}`,
            name: `Sealed product ${productId}`,
            scopeKey: "single-sealed-product",
            values: { sealedProductId: productId, languageCode },
            languageCode,
          },
        ];
      }

      return [
        {
          targetId: `card:${productId}`,
          name: `Card ${productId}`,
          scopeKey: "single-card",
          values: { cardId: productId, languageCode },
          languageCode,
        },
      ];
    }

    const expansionId = scope.setId?.trim() || null;
    if (expansionId && supportsImportTargetOptionScope(providerProfile, "expansion")) {
      return [
        {
          targetId: expansionId,
          name: scope.setName || expansionId,
          scopeKey: "expansion",
          values: {
            languageCode,
            setId: expansionId,
            expansionId,
            seriesId: scope.seriesId?.trim() ?? "",
          },
          languageCode,
        },
      ];
    }

    if (!expansionId && supportsImportTargetOptionScope(providerProfile, "expansion")) {
      const options = await listProviderImportTargetOptions({
        providerProfileVersion,
        queryScope: "expansion",
        languageCode,
        parentValue: scope.seriesId?.trim() || null,
        unitKey,
        onWaiting,
      });
      return options.map((option) => ({
        targetId: option.value,
        name: option.label,
        scopeKey: "expansion",
        values: {
          languageCode,
          setId: option.value,
          expansionId: option.value,
          seriesId: option.parentValue ?? scope.seriesId?.trim() ?? "",
        },
        languageCode,
      }));
    }

    const scopedSetName = scope.setName?.trim() || scope.setId?.trim() || null;
    const usesProductLineSetNames = providerProfile.supportedScopes.includes("product-line/category");
    if (scopedSetName && usesProductLineSetNames && supportsImportTargetOptionScope(providerProfile, "set-name")) {
      const productLine = await resolveProductLineImportParent(scope, providerProfileVersion, unitKey);
      return [
        {
          targetId: `set:${productLine.productLineId}:${scopedSetName}`,
          name: scopedSetName,
          scopeKey: "set-name",
          values: {
            productLineId: productLine.productLineId,
            productLineName: productLine.productLineName,
            setName: scopedSetName,
            cleanSetName: scopedSetName,
            languageCode,
          },
          languageCode,
        },
      ];
    }

    if (!scopedSetName && usesProductLineSetNames && supportsImportTargetOptionScope(providerProfile, "set-name")) {
      const productLine = await resolveProductLineImportParent(scope, providerProfileVersion, unitKey);
      const options = await listProviderImportTargetOptions({
        providerProfileVersion,
        queryScope: "set-name",
        languageCode,
        parentValue: productLine.productLineId,
        unitKey,
      });
      return options
        .filter((option) => option.metadata.active !== false)
        .map((option) => {
          const setName =
            option.metadata.cleanSetName === undefined ? option.value : String(option.metadata.cleanSetName);
          return {
            targetId: `set:${productLine.productLineId}:${setName}`,
            name: option.label || setName,
            scopeKey: "set-name",
            values: {
              productLineId: productLine.productLineId,
              productLineName: productLine.productLineName,
              setName,
              cleanSetName: setName,
              languageCode,
            },
            languageCode,
          };
        });
    }

    const setCode = scope.setId || scope.setName || null;
    if (setCode) {
      return [
        {
          targetId: `set:${setCode}`,
          name: scope.setName || setCode,
          scopeKey: "set",
          values: {
            setCode,
            setId: setCode,
            expansionId: setCode,
            ...(scope.setName ? { setName: scope.setName } : {}),
            languageCode,
          },
          languageCode,
        },
      ];
    }

    throw new Error(
      `Provider '${providerProfileVersion.providerKey}' integration unit '${unitKey}' import requires a set code or card id.`,
    );
  }

  function supportsImportTargetOptionScope(
    profile: CatalogProviderIntegrationProfile,
    queryScope: ProviderIntegrationImportTargetOptionScope,
  ): boolean {
    return profile.optionQueries.some((query) => query.scope === queryScope);
  }

  async function listProviderImportTargetOptions(input: {
    providerProfileVersion: CatalogProviderIntegrationProfileVersionRecord;
    queryScope: ProviderIntegrationImportTargetOptionScope;
    languageCode: string;
    parentValue: string | null;
    unitKey: string;
    onWaiting?: () => void | Promise<void>;
  }): Promise<readonly CatalogProviderIntegrationOption[]> {
    const query = input.providerProfileVersion.profile.optionQueries.find(
      (candidate) => candidate.scope === input.queryScope,
    );
    if (!query) {
      throw new Error(
        `Provider '${input.providerProfileVersion.providerKey}' profile '${input.providerProfileVersion.profileKey}' does not declare a ${input.queryScope} import target query.`,
      );
    }

    const adapter = providerAdapterForProfileVersion(input.providerProfileVersion);
    const result = await adapter.listOptions({
      unitKey: input.unitKey,
      optionKind: query.queryKind,
      parentValues: {
        languageCode: input.languageCode,
        parentValue: input.parentValue ?? "",
        seriesId: input.queryScope === "expansion" ? (input.parentValue ?? "") : "",
        productLineId: input.queryScope === "set-name" ? (input.parentValue ?? "") : "",
      },
      onWaiting: input.onWaiting,
    });

    return listCatalogProviderIntegrationOptionsFromProfiles({
      profiles: [input.providerProfileVersion.profile],
      providerKey: input.providerProfileVersion.providerKey,
      queryKind: query.queryKind,
      languageCode: input.languageCode,
      parentValue: input.parentValue,
      defaultProviderKey: input.providerProfileVersion.providerKey,
      transports: {
        listTcgdexExpansions: async () => result.items.map(tcgdexExpansionOptionRecord),
        listTcgplayerSetNames: async () => result.items.map(tcgplayerSetNameOptionRecord),
      },
    });
  }

  async function resolveProductLineImportParent(
    scope: SourceObservationIntegrationJobScope,
    providerProfileVersion: CatalogProviderIntegrationProfileVersionRecord,
    unitKey: string,
  ): Promise<Readonly<{ productLineId: string; productLineName: string }>> {
    const productLineId = scope.productLineId?.trim() || scope.seriesId?.trim() || null;
    if (!productLineId) {
      throw new Error(
        `Provider '${providerProfileVersion.providerKey}' set-name import requires productLineId/categoryId or productId.`,
      );
    }

    const query = providerProfileVersion.profile.optionQueries.find(
      (candidate) => candidate.scope === "product-line/category",
    );
    if (!query) {
      return { productLineId, productLineName: productLineId };
    }

    const adapter = providerAdapterForProfileVersion(providerProfileVersion);
    const result = await adapter.listOptions({ unitKey, optionKind: query.queryKind });
    const option = result.items.find((item) => String(item.value).trim() === productLineId);
    if (!option) {
      throw new Error(`Provider product line '${productLineId}' was not found.`);
    }

    const productLineName = option.metadata?.productLineName?.trim() || option.label || productLineId;
    return { productLineId, productLineName };
  }

  async function previewProviderAdapterIntegrationImportTargets(
    scope: SourceObservationIntegrationJobScope,
    providerProfileVersion: CatalogProviderIntegrationProfileVersionRecord,
  ): Promise<readonly SourceObservationIntegrationImportPreviewTarget[]> {
    const adapter = providerAdapterForProfileVersion(providerProfileVersion);
    const targets = await resolveProviderAdapterImportTargets(scope, providerProfileVersion);
    return Promise.all(
      targets.map(async (target) => {
        const plan = await adapter.planImport({
          unitKey: catalogProviderProfileVersionIngestionUnitKey(providerProfileVersion),
          scopeKey: target.scopeKey,
          values: target.values,
        });
        return integrationImportPreviewTargetFromPlan({
          targetId: target.targetId,
          name: target.name,
          languageCode: target.languageCode,
          plan,
        });
      }),
    );
  }

  async function importProviderAdapterIntegrationTarget(input: {
    target: ProviderAdapterIntegrationImportTarget;
    providerProfile: CatalogProviderIntegrationProfile;
    providerProfileVersion: CatalogProviderIntegrationProfileVersionRecord;
    syncRunId?: string | null;
    context: EventStoreContext;
    onProgress?: (progress: ProviderAdapterImportProgress) => void | Promise<void>;
    beforeRecordObservation?: () => Promise<void>;
    beforeProviderRequest?: () => Promise<void>;
    runImportSideEffect?: DurableSideEffectRunner;
    adapterOverride?: ProviderAdapter;
    observedAtForEnvelope?: (envelope: ProviderPayloadEnvelope) => string;
  }): Promise<SourceObservationIntegrationJobOutcome> {
    let providerUsagePlan: ProviderImportPlan | null = null;
    const providerUsageRequestKeys = new Set<string>();
    try {
      const adapter = input.adapterOverride ?? providerAdapterForProfileVersion(input.providerProfileVersion);
      const unitKey = catalogProviderProfileVersionIngestionUnitKey(input.providerProfileVersion);
      const plan = await adapter.planImport({
        unitKey,
        scopeKey: input.target.scopeKey,
        values: input.target.values,
      });
      providerUsagePlan = plan;
      const contract = requireSourceObservationMappingContract(input.providerProfileVersion);
      const importObservedAt = new Date().toISOString();
      const estimatedPayloads = plan.estimatedPayloads ?? 1;
      const alreadyRecorded = await observationsAlreadyRecordedBy(input.syncRunId, input.providerProfile.providerKey);
      let observed = 0;
      const payloadFailures: string[] = [];
      const leftOut: string[] = [];
      const recordedObservations: Array<Readonly<{ observation: SourceObservationRecordInput; payload: JsonValue }>> =
        [];

      for await (const envelope of adapter.fetchPayloads(plan, {
        onProgress: (progress) =>
          input.onProgress?.({
            currentName: progress.currentLabel ?? input.target.name,
            completed: progress.completed,
            total: progress.total,
          }),
        onIncomplete: (reason) => leftOut.push(reason),
        beforeRequest: input.beforeProviderRequest,
      })) {
        const observedAt = input.observedAtForEnvelope?.(envelope) ?? importObservedAt;
        const providerRequestKey = envelope.provenance.sourceUrl?.trim();
        if (providerRequestKey) {
          providerUsageRequestKeys.add(providerRequestKey);
        }
        const preparedPayload = prepareProviderAdapterSourceObservationPayload({
          payload: toJsonValue(envelope.payload),
          providerProfile: input.providerProfile,
        });
        if (preparedPayload.kind === "failure") {
          payloadFailures.push(preparedPayload.reason);
          continue;
        }
        await input.beforeRecordObservation?.();
        const mapped = requireCatalogProviderSourceObservation({
          contract,
          payload: preparedPayload.payload,
          observedAt,
        });
        const earlier = alreadyRecorded.get(mapped.observationId);
        const recordedEarlier = earlier !== undefined && isSameSourceRevision(earlier, mapped);
        // Merge candidates name the revision they were built from, so keep the time it was recorded with.
        const observation = recordedEarlier
          ? { ...mapped, observedAt: new Date(earlier.observed_at).toISOString() }
          : mapped;
        if (observed === 0 && isPokemonCardSourceObservationNormalized(observation.normalized)) {
          await ensurePokemonReferenceHierarchy({
            deps,
            referenceData,
            profile: input.providerProfile,
            normalized: observation.normalized,
            context: input.context,
          });
        }
        const writeObservation = () =>
          recordObservation({ ...observation, syncRunId: input.syncRunId ?? null }, input.context);
        if (!recordedEarlier) {
          if (input.runImportSideEffect) {
            await input.runImportSideEffect(writeObservation);
          } else {
            await writeObservation();
          }
          // The row no longer describes this card, should the provider send it twice in one set.
          alreadyRecorded.delete(observation.observationId);
        }
        recordedObservations.push({
          observation: { ...observation, syncRunId: input.syncRunId ?? null },
          payload: preparedPayload.payload,
        });
        observed += 1;
        await input.onProgress?.({
          currentName: input.target.name,
          completed: observed,
          total: Math.max(estimatedPayloads, observed),
        });
      }

      await ingestAliasCandidatesForImportedTarget({
        providerProfile: input.providerProfile,
        contract,
        recordedObservations,
        observedAt: importObservedAt,
      });

      let withoutCandidate: string | null = null;
      let reviewedEvidenceChanged = 0;
      let reviewedCatalogItemReferencesRefreshed = 0;
      let reviewedCatalogItemReferencesAlreadyLinked = 0;
      let reviewedCatalogItemReferencesPendingApplication = 0;
      let reviewedCatalogItemReferencesRefused = 0;
      if (input.syncRunId && recordedObservations.length > 0) {
        const reconcile = (signal?: AbortSignal) =>
          persistCatalogMergeCandidatesFromObservations(
            recordedObservations.map((recorded) => sourceObservationRecordToCandidateRow(recorded.observation)),
            input.context,
            {
              preserveTerminalProviderReplays: true,
              signal,
              onProgress: ({ stage, completed, total }) =>
                input.onProgress?.({
                  currentName: `${input.target.name}: ${
                    stage === "linking-catalog-items" ? "Catalog Items linked" : "reviewed candidates compared"
                  } ${completed} of ${total}`,
                  completed: observed,
                  total: Math.max(estimatedPayloads, observed),
                }),
              onReviewedCatalogItemReferenceRefresh: async (refresh) => {
                const result = await linkReviewedCatalogItemReferences({
                  items,
                  refresh,
                  context: input.context,
                  signal,
                  onLinked: () => {
                    reviewedCatalogItemReferencesRefreshed += 1;
                  },
                });
                reviewedCatalogItemReferencesAlreadyLinked += result.alreadyLinked;
                reviewedCatalogItemReferencesRefused += result.refused;
              },
            },
          );
        const reconciled = input.runImportSideEffect ? await input.runImportSideEffect(reconcile) : await reconcile();
        withoutCandidate = withoutMergeCandidateReason(
          new Set(recordedObservations.map((recorded) => recorded.observation.observationId)),
          reconciled.exclusions,
        );
        reviewedEvidenceChanged = reconciled.reviewedEvidenceChangedCandidateIds.length;
        reviewedCatalogItemReferencesPendingApplication =
          reconciled.reviewedCatalogItemReferenceRefreshesPendingApplication;
      }

      return {
        providerKey: input.providerProfile.providerKey,
        languageCode: input.target.languageCode,
        expansionId: input.target.targetId,
        status: payloadFailures.length > 0 || leftOut.length > 0 ? "failed" : observed > 0 ? "imported" : "skipped",
        observed,
        reapplied: 0,
        reason:
          payloadFailures.length > 0
            ? payloadFailureReason(payloadFailures, observed, input.providerProfile.displayName)
            : observed > 0 || leftOut.length > 0
              ? [
                  ...leftOut,
                  withoutCandidate,
                  reviewedEvidenceChangedReason(
                    reviewedEvidenceChanged,
                    reviewedCatalogItemReferencesRefreshed,
                    reviewedCatalogItemReferencesAlreadyLinked,
                    reviewedCatalogItemReferencesPendingApplication,
                    reviewedCatalogItemReferencesRefused,
                  ),
                ]
                  .filter((part) => part !== null)
                  .join(" ") || null
              : `No provider payloads found for ${input.target.name}.`,
        providerUsageEvidence: providerUsageEvidenceFromImportPlan(plan, providerUsageRequestKeys),
      };
    } catch (error) {
      if (
        error instanceof ProviderSendStoppedError ||
        error instanceof SourceObservationJobCancelledError ||
        isDurableJobHandoffError(error)
      ) {
        throw error;
      }

      return {
        providerKey: input.providerProfile.providerKey,
        languageCode: input.target.languageCode,
        expansionId: input.target.targetId,
        status: "failed",
        observed: 0,
        reapplied: 0,
        reason: error instanceof Error ? error.message : "Provider adapter import failed.",
        providerUsageEvidence: providerUsagePlan
          ? providerUsageEvidenceFromImportPlan(providerUsagePlan, providerUsageRequestKeys)
          : null,
      };
    }
  }

  function providerAdapterForProfileVersion(
    profileVersion: CatalogProviderIntegrationProfileVersionRecord,
  ): ProviderAdapter<unknown> {
    if (profileVersion.active) {
      return providerAdapterRegistry.require(profileVersion.providerKey);
    }

    if (profileVersion.profile.connector.kind === "tcgdex-json") {
      return bindProviderAdapter(createTcgdexProviderAdapter({ loadActiveProfileVersion: async () => profileVersion }));
    }

    if (profileVersion.providerKey === "tcgplayer") {
      return bindProviderAdapter(
        createTcgplayerProviderAdapter({
          loadProfileVersions: async () => [profileVersion],
        }),
      );
    }

    return providerAdapterRegistry.require(profileVersion.providerKey);
  }

  /** How many of the imported products were left out of merge candidates, and why. */
  function withoutMergeCandidateReason(
    imported: ReadonlySet<string>,
    exclusions: readonly CatalogMergeCandidateMatchExclusion[],
  ): string | null {
    const codes = new Map(
      exclusions.flatMap(({ observationId, code }) => (imported.has(observationId) ? [[observationId, code]] : [])),
    );
    if (codes.size === 0) return null;
    const causes = (
      [
        ["unmapped-provider-scope", "matches no accepted scope mapping", "match no accepted scope mapping"],
        ["ambiguous-provider-scope", "matches more than one Catalog scope", "match more than one Catalog scope"],
        ["invalid-merge-identity", "has no language", "have no language"],
        [
          "finish-held-by-review",
          "has a finish that a reviewed card already holds",
          "have a finish that a reviewed card already holds",
        ],
      ] as const
    ).flatMap(([code, one, several]) => {
      const count = [...codes.values()].filter((found) => found === code).length;
      return count === 0 ? [] : [`${count} ${count === 1 ? one : several}`];
    });
    return `${codes.size} of ${imported.size} imported products got no merge candidate: ${causes.join("; ")}.`;
  }

  // Reviewed decisions stand. Additive external references are linked automatically for applied
  // candidate promotions; other changed facts remain review-preserved.
  function reviewedEvidenceChangedReason(
    count: number,
    referencesRefreshed: number,
    referencesAlreadyLinked: number,
    referencesPendingApplication: number,
    referencesRefused: number,
  ): string | null {
    if (count === 0) return null;
    const candidateText =
      count === 1
        ? "1 reviewed Catalog Merge Candidate kept its decision"
        : `${count} reviewed Catalog Merge Candidates kept their decisions`;
    if (referencesRefreshed > 0 || referencesPendingApplication > 0 || referencesRefused > 0) {
      const details: string[] = [];
      if (referencesRefreshed > 0) {
        details.push(
          referencesRefreshed === 1
            ? "1 additive external Catalog Item reference was linked to its promoted Catalog Item"
            : `${referencesRefreshed} additive external Catalog Item references were linked to promoted Catalog Items`,
        );
      }
      if (referencesAlreadyLinked > 0) {
        details.push(
          referencesAlreadyLinked === 1
            ? "1 external Catalog Item reference was already linked to its promoted Catalog Item"
            : `${referencesAlreadyLinked} external Catalog Item references were already linked to promoted Catalog Items`,
        );
      }
      if (referencesPendingApplication > 0) {
        details.push(
          referencesPendingApplication === 1
            ? "1 new external Catalog Item reference will be linked on the next import after its candidate promotion is applied"
            : `${referencesPendingApplication} new external Catalog Item references will be linked on the next import after their candidate promotions are applied`,
        );
      }
      if (referencesRefused > 0) {
        details.push(
          referencesRefused === 1
            ? "1 external Catalog Item reference could not be linked because its Catalog Item cannot be modified"
            : `${referencesRefused} external Catalog Item references could not be linked because their Catalog Items cannot be modified`,
        );
      }
      return `${candidateText} although provider evidence changed. ${details.join("; ")}; reviewed Catalog Item facts and identity were not rewritten.`;
    }
    return `${candidateText} although provider evidence changed. No reviewed Catalog Item facts or identity were rewritten; non-additive evidence remains preserved under the reviewed decision.`;
  }

  function payloadFailureReason(failures: readonly string[], observed: number, providerDisplayName: string): string {
    const failureText = failures.length === 1 ? failures[0] : `${failures.length} product details failed.`;
    return observed > 0
      ? `Imported ${observed} ${providerDisplayName} product details before ${failureText}`
      : failureText;
  }

  async function ingestAliasCandidatesForImportedTarget(input: {
    providerProfile: CatalogProviderIntegrationProfile;
    contract: ReturnType<typeof requireSourceObservationMappingContract>;
    recordedObservations: readonly Readonly<{ observation: SourceObservationRecordInput; payload: JsonValue }>[];
    observedAt: string;
  }): Promise<void> {
    if (!input.providerProfile.capabilities.includes("alias-candidate-extraction")) {
      return;
    }

    if (input.providerProfile.connector.kind !== "tcgdex-json") {
      return;
    }

    await ingestTcgdexAliasCandidates({
      profile: input.providerProfile,
      observations: input.recordedObservations.map((recorded) => ({
        observationId: recorded.observation.observationId,
        sourceProfileKey: input.contract.profileKey,
        sourceProfileVersion: input.contract.profileVersion,
        mappingFingerprint: catalogProviderSourceMappingFingerprint(input.contract),
        payload: recorded.payload as TcgdexObservationPayload["payload"],
      })),
      persist: aliasCandidateSink,
      observedAt: input.observedAt,
    });
  }

  return {
    resolveProviderAdapterImportTargets,
    previewProviderAdapterIntegrationImportTargets,
    importProviderAdapterIntegrationTarget,
  };
}

export type SourceObservationProviderImportRuntime = ReturnType<typeof createSourceObservationProviderImportRuntime>;
