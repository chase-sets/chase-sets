import { withBulkReviewRetryPause } from "./bulk-review-retry";
import { bindCatalogProviderServices, readProviderSendWindow } from "./providers/provider-send-runtime";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import { withCatalogAdminRealtimeInvalidation } from "../../../support/projection-support/realtime-invalidation";
import type { CatalogItemServices } from "../../catalog-items/api/runtime";
import type { ProductContentServices } from "../../product-contents/api/runtime";
import type { ReferenceDataServices } from "../../reference-data/api/runtime";
import {
  decideSourceObservation,
  evolveSourceObservationWithoutSourcePayload,
  initialSourceObservationState,
  SOURCE_OBSERVATION_PAYLOAD_EVENT_TYPES,
  type SourceObservationEvent,
} from "../domain/domain";
import { buildSourceObservationProjectionHandlers } from "../read-model/projection";
import {
  getSourceObservationDetail,
  listCatalogMergeCandidates,
  listSourceObservations,
  listSourceObservationIntegrationScopes,
} from "../read-model/queries";
import { upsertSourceObservationAliasCandidates } from "../../alias-equivalence/read-model/projection";
import type { PgQueryable, PgTransactionalPool, PostgresEventStore } from "@chase-sets/event-core-postgres";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createPostgresDurableJobStore } from "@chase-sets/platform-runtime/durable-job-store";
import { createPostgresDurableJobWorkUnitStore } from "@chase-sets/platform-runtime/durable-job-work-units";
import { createCatalogIntegrationDryRunProofRegistry } from "./governance/catalog-integration-dry-run-proofs";
import {
  createCatalogIntegrationRolloutControlPolicyFromEnv,
  type CatalogIntegrationRolloutControlPolicy,
} from "./governance/catalog-integration-rollout-controls";
import { ProviderAdapterRegistry } from "./provider-adapters/registry";
import { createReferenceCardsProviderAdapter } from "./provider-adapters/reference-cards";
import {
  createTcgdexProviderAdapter,
  TCGDEX_POKEMON_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
} from "./provider-adapters/tcgdex";
import { createTcgplayerProviderAdapter } from "./provider-adapters/tcgplayer";
import { createMtgjsonProviderAdapter } from "./provider-adapters/mtgjson";
import { createLorcanajsonProviderAdapter } from "./provider-adapters/lorcanajson";
import { createLorcastProviderAdapter } from "./provider-adapters/lorcast";
import { createScryfallProviderAdapter } from "./provider-adapters/scryfall";
import { createYgoprodeckProviderAdapter } from "./provider-adapters/ygoprodeck";
import { createYgojsonProviderAdapter } from "./provider-adapters/ygojson";
import { createScrydexOnePieceProviderAdapter } from "./provider-adapters/scrydex-one-piece";
import { storeBatchImport } from "../../scope-sync-batches/read-model/import-credits";
import { createPgCatalogProviderOptionQueryCacheStore } from "./providers/provider-option-query-cache";
import { runProviderSendRequest } from "./providers/provider-send-admission";
import { fetchTcgdexSetFacts } from "./providers/tcgdex-client";
import { staticCatalogProviderIntegrationProfileVersions } from "./source-observation-runtime-contracts";
import type {
  CatalogProviderIntegrationProfileVersionReader,
  CatalogSyncRunFanoutProgress,
  CatalogSyncRunFanoutResult,
  CatalogSyncRunPayload,
  BulkSourceObservationProgress,
  CatalogMergeCandidateBulkJob,
  CatalogMergeCandidateBulkJobPayload,
  CatalogMergeCandidateBulkJobResult,
  CatalogMergeCandidateBulkUnitResult,
  CatalogMergeCandidateBulkWorkUnitPayload,
  SourceObservationAliasCandidateSink,
  SourceObservationAliasPromotion,
  SourceObservationBulkJob,
  SourceObservationBulkJobPayload,
  SourceObservationBulkJobResult,
  SourceObservationBulkWorkUnitPayload,
  SourceObservationBulkWorkUnitResult,
  SourceObservationIntegrationJob,
  SourceObservationIntegrationJobOutcome,
  SourceObservationIntegrationJobPayload,
  SourceObservationIntegrationJobResult,
  SourceObservationIntegrationWorkUnitPayload,
  SourceObservationServices,
} from "./source-observation-runtime-contracts";
import {
  scrydexOnePieceCredentialsFromEnv,
  listTcgdexLanguagesThroughAdapter,
  listTcgdexSeriesThroughAdapter,
  listTcgdexExpansionsThroughAdapter,
  queryProviderIntegrationOptions,
  listProviderIntegrationOptions,
} from "./providers/provider-option-queries";
import {
  loadSelectedOptionAuthoringSchema,
  loadPromotionTargetAuthoringSchema,
} from "./governance/catalog-integration-control-plane-readiness";
import {
  toSourceObservationBulkJobEventSnapshot,
  toSourceObservationIntegrationJobEventSnapshot,
  toCatalogSyncRunFanoutEventSnapshot,
  sourceObservationRetentionCutoff,
} from "./source-observation-job-serialization";
import {
  requireCatalogImportProfileVersion,
  snapshotCatalogProfileVersion,
  integrationProfileSnapshotKey,
} from "./source-observation-promotion-execution";
import { createSetNameRequestRuntime } from "./source-observation-set-name-requests";
import { setProductsRequestLine } from "./providers/tcgplayer/sealed-request-coordinates";
import {
  createCatalogProviderIntegrationProfileVersionStore,
  lockActiveCatalogProviderProfileVersion,
} from "./providers/provider-integration-profile-store";
import { catalogSetNamesProductLineId } from "./providers/catalog-sync-scope-planner";
import { createCatalogSetNameRequestRecheck } from "./source-observation-catalog-sync-run-runtime";
import { createSourceObservationMergeCandidateRuntime } from "./source-observation-merge-candidate-runtime";
import { createSourceObservationPromotionReapplyRuntime } from "./source-observation-promotion-reapply-runtime";
import { createSourceObservationProviderImportRuntime } from "./source-observation-provider-import-runtime";
import {
  createCatalogScopeSyncStateRuntime,
  recordCatalogScopeSyncFailureForLinkedJob,
  createCatalogSyncRunFanoutRuntime,
} from "./source-observation-catalog-sync-run-runtime";
import { createSourceObservationIntegrationJobRuntime } from "./source-observation-integration-job-runtime";
import { createSourceObservationBulkReviewJobRuntime } from "./source-observation-bulk-review-job-runtime";
import {
  createSourceObservationMergeCandidateBulkJobRuntime,
  toCatalogMergeCandidateBulkJobEventSnapshot,
} from "./source-observation-merge-candidate-bulk-job-runtime";
import { countNewerPromotedCards, readCatalogScopePromotion } from "./source-observation-scope-promotion";
import { isCatalogSetBeingImported } from "./source-observation-set-imports";
import { createSourceObservationIntegrationEngineRuntime } from "./source-observation-integration-engine-runtime";
export {
  ensurePokemonReferenceHierarchy,
  resolvePokemonReferenceHierarchy,
  resolveYugiohSealedProductSetReference,
} from "./source-observation-promotion-reference-hierarchy";
export {
  prepareProviderAdapterSourceObservationPayload,
  requireSourceObservationMappingContract,
} from "./source-observation-promotion-execution";
export type {
  BulkSourceObservationPromotionOutcome,
  BulkSourceObservationPromotionResult,
  BulkSourceObservationReapplyOutcome,
  BulkSourceObservationReapplyResult,
  BulkSourceObservationProgress,
  SourceObservationBulkJobAction,
  SourceObservationBulkJobStatus,
  SourceObservationBulkJob,
  SourceObservationJobEvent,
  SourceObservationPromotionOutcomeRecord,
  SourceObservationBulkJobResult,
  SourceObservationJobRunContext,
  SourceObservationIntegrationJobAction,
  SourceObservationReapplyProfileMode,
  SourceObservationIntegrationJobScope,
  RepresentativeCatalogProductAssetSource,
  SourceObservationIntegrationProfileSnapshot,
  SourceObservationIntegrationJobOutcome,
  SourceObservationProviderUsageEvidence,
  SourceObservationIntegrationImportPreviewTarget,
  SourceObservationIntegrationImportPreview,
  SourceObservationIntegrationJobResult,
  SourceObservationIntegrationJobOperatorStatus,
  SourceObservationIntegrationJobLifecycleCommandErrorCode,
  SourceObservationIntegrationJobConsistency,
  SourceObservationIntegrationJob,
  CatalogSyncRunChildStatus,
  CatalogSyncRunOperatorStatus,
  CatalogSyncRunSelectedUnitSnapshot,
  CatalogSyncRunChildJobLink,
  CatalogSyncRunChildJob,
  CatalogSyncRunProgress,
  CatalogSyncRunConsistency,
  CatalogSyncRun,
  SourceObservationIntegrationOption,
  SourceObservationSelectedOptionAuthoringSchema,
  SourceObservationPromotionTargetAuthoringSchema,
  SourceObservationPromotionTargetAuthoringRecord,
  CatalogIntegrationControlPlaneReadiness,
  CatalogIntegrationControlPlaneUnitReadiness,
  CatalogIntegrationControlPlaneDiagnostic,
  CatalogIntegrationControlPlaneDryRunEvidence,
  SourceObservationCommandServices,
  ProviderAdapterServices,
  ProviderOptionQueryServices,
  ProviderProfileAdminServices,
  CatalogIntegrationEngineServices,
  SourceObservationReviewServices,
  PromotionReapplyServices,
  BulkReviewJobServices,
  CatalogMergeCandidateBulkJob,
  CatalogMergeCandidateBulkJobKind,
  CatalogMergeCandidateBulkJobPage,
  CatalogMergeCandidateBulkJobResult,
  CatalogMergeCandidateBulkJobServices,
  CatalogMergeCandidateBulkUnitResult,
  CatalogScopeSyncUnitStateReadModel,
  IntegrationJobServices,
  SourceObservationReadServices,
  CatalogMergeCandidateGenerationResult,
  CatalogMergeCandidateActionResult,
  CatalogMergeCandidateServices,
  SourceObservationRetentionServices,
  SourceObservationProjectorServices,
  SourceObservationServices,
  SourceObservationAliasCandidateSink,
  SourceObservationAliasPromotion,
} from "./source-observation-runtime-contracts";
export type { CatalogMergeCandidateReviewCommandErrorCode } from "./source-observation-runtime-contracts";
export {
  CatalogMergeCandidateReviewCommandError,
  SourceObservationIntegrationJobLifecycleCommandError,
  catalogMergeCandidateBulkJobKinds,
  isCatalogMergeCandidateReviewCommandError,
  isSourceObservationIntegrationJobLifecycleCommandError,
} from "./source-observation-runtime-contracts";

/**
 * Composition root for the Source Observation slice. Everything here is
 * wiring: build the shared substrate (aggregate command handler, projectors,
 * durable job stores, provider adapter registry), compose the facet-aligned
 * sub-runtimes over it, and assemble the single `SourceObservationServices`
 * surface the routes and composition roots consume. Domain behavior lives in
 * the sub-runtime modules imported above.
 */
export function createSourceObservationRuntime(
  deps: CatalogRuntimeDeps & { extensionObservationPool?: PgTransactionalPool },
  items: CatalogItemServices,
  referenceData: ReferenceDataServices,
  profileVersions: CatalogProviderIntegrationProfileVersionReader = staticCatalogProviderIntegrationProfileVersions,
  rolloutControlPolicy: CatalogIntegrationRolloutControlPolicy = createCatalogIntegrationRolloutControlPolicyFromEnv(),
  aliasCandidateSink: SourceObservationAliasCandidateSink = (candidates, observedAt) =>
    upsertSourceObservationAliasCandidates(deps.db, candidates, observedAt),
  aliasPromotion: SourceObservationAliasPromotion | null = null,
  productContents: ProductContentServices | null = null,
): SourceObservationServices & {
  currentCatalogObservationRequest?: ReturnType<typeof createSetNameRequestRuntime>["current"];
  answerTcgplayerSetNameRequest?: ReturnType<typeof createSetNameRequestRuntime>["answer"];
  answerTcgplayerSealedRequest?: ReturnType<typeof createSetNameRequestRuntime>["answerSealed"];
} {
  const commandHandlerOn = (eventStore: EventStore) =>
    createAggregateCommandHandler({
      eventStore,
      codec: createPassthroughDomainEventCodec<SourceObservationEvent>(),
      initialState: () => initialSourceObservationState,
      // No decision reads the provider payload, and an import records every card of a set.
      evolve: evolveSourceObservationWithoutSourcePayload,
      omitPayloadOf: SOURCE_OBSERVATION_PAYLOAD_EVENT_TYPES,
      decide: decideSourceObservation,
    }).commandHandler;
  const commandHandler = commandHandlerOn(deps.eventStore);
  const commandHandlerIn = (client: PgQueryable) => {
    const { eventStore } = deps;
    const { readStreamInTransaction, appendToStreamInTransaction }: Partial<PostgresEventStore> = eventStore;
    if (!readStreamInTransaction || !appendToStreamInTransaction) {
      throw new Error("A bulk review needs an event store that can append in its transaction.");
    }
    return commandHandlerOn({
      ...eventStore,
      readStream: (input) => readStreamInTransaction(client, input),
      appendToStream: (input) => appendToStreamInTransaction(client, input),
    });
  };
  const projectors = [
    createProjectionHandlerSet({
      projectionName: "catalog-source-observation-projection",
      handlers: withCatalogAdminRealtimeInvalidation(buildSourceObservationProjectionHandlers(deps.db), deps.db, {
        projectionName: "catalog-source-observation-projection",
        surface: "source-observations",
        shouldInvalidate: shouldInvalidateSourceObservationEvent,
      }),
    }),
  ];
  const bulkReviewJobStore = createPostgresDurableJobStore<
    SourceObservationBulkJobPayload,
    BulkSourceObservationProgress,
    SourceObservationBulkJobResult,
    SourceObservationBulkJob
  >(
    deps.db,
    {
      jobsTable: "catalog_source_observation_bulk_review_jobs",
      eventsTable: "catalog_source_observation_bulk_review_job_events",
      notifyChannel: "catalog_source_observation_durable_job_events",
    },
    {
      eventSnapshot: toSourceObservationBulkJobEventSnapshot,
      notificationWaiterPool: deps.notificationWaiterPool,
    },
  );
  const bulkReviewWorkUnitStore = createPostgresDurableJobWorkUnitStore<
    SourceObservationBulkJobPayload,
    BulkSourceObservationProgress,
    SourceObservationBulkJobResult,
    SourceObservationBulkWorkUnitPayload,
    SourceObservationBulkWorkUnitResult,
    SourceObservationBulkJob
  >(
    deps.db,
    {
      jobsTable: "catalog_source_observation_bulk_review_jobs",
      eventsTable: "catalog_source_observation_bulk_review_job_events",
      workUnitsTable: "catalog_source_observation_bulk_review_work_units",
      notifyChannel: "catalog_source_observation_durable_job_events",
    },
    {
      workflowName: "catalog.source-observation-bulk-review",
      eventSnapshot: toSourceObservationBulkJobEventSnapshot,
    },
  );
  // The same stores over one transaction's client: a bulk promotion admission
  // enqueues inside the transaction whose reads it checked. Waiters and the
  // retention sweeps stay on the pooled stores above. The stores get only the
  // client's query: a pg client also has connect(), which they would take for a
  // pool's and call to open a transaction of their own on it.
  const bulkReviewStoresIn = (client: PgQueryable) => bulkReviewStoresOn({ query: client.query.bind(client) });
  const bulkReviewStoresOn = (db: PgQueryable) => ({
    jobStore: createPostgresDurableJobStore<
      SourceObservationBulkJobPayload,
      BulkSourceObservationProgress,
      SourceObservationBulkJobResult,
      SourceObservationBulkJob
    >(
      db,
      {
        jobsTable: "catalog_source_observation_bulk_review_jobs",
        eventsTable: "catalog_source_observation_bulk_review_job_events",
        notifyChannel: "catalog_source_observation_durable_job_events",
      },
      { eventSnapshot: toSourceObservationBulkJobEventSnapshot },
    ),
    workUnitStore: createPostgresDurableJobWorkUnitStore<
      SourceObservationBulkJobPayload,
      BulkSourceObservationProgress,
      SourceObservationBulkJobResult,
      SourceObservationBulkWorkUnitPayload,
      SourceObservationBulkWorkUnitResult,
      SourceObservationBulkJob
    >(
      db,
      {
        jobsTable: "catalog_source_observation_bulk_review_jobs",
        eventsTable: "catalog_source_observation_bulk_review_job_events",
        workUnitsTable: "catalog_source_observation_bulk_review_work_units",
        notifyChannel: "catalog_source_observation_durable_job_events",
      },
      {
        workflowName: "catalog.source-observation-bulk-review",
        eventSnapshot: toSourceObservationBulkJobEventSnapshot,
      },
    ),
  });
  // Catalog Merge Candidate scope jobs share the bulk review tables and claim
  // budget; their own typed views keep candidate payloads out of the
  // observation job serializers.
  const mergeCandidateBulkJobStore = createPostgresDurableJobStore<
    CatalogMergeCandidateBulkJobPayload,
    BulkSourceObservationProgress,
    CatalogMergeCandidateBulkJobResult,
    CatalogMergeCandidateBulkJob
  >(
    deps.db,
    {
      jobsTable: "catalog_source_observation_bulk_review_jobs",
      eventsTable: "catalog_source_observation_bulk_review_job_events",
      notifyChannel: "catalog_source_observation_durable_job_events",
    },
    {
      eventSnapshot: toCatalogMergeCandidateBulkJobEventSnapshot,
      notificationWaiterPool: deps.notificationWaiterPool,
    },
  );
  const mergeCandidateBulkWorkUnitStore = createPostgresDurableJobWorkUnitStore<
    CatalogMergeCandidateBulkJobPayload,
    BulkSourceObservationProgress,
    CatalogMergeCandidateBulkJobResult,
    CatalogMergeCandidateBulkWorkUnitPayload,
    CatalogMergeCandidateBulkUnitResult,
    CatalogMergeCandidateBulkJob
  >(
    deps.db,
    {
      jobsTable: "catalog_source_observation_bulk_review_jobs",
      eventsTable: "catalog_source_observation_bulk_review_job_events",
      workUnitsTable: "catalog_source_observation_bulk_review_work_units",
      notifyChannel: "catalog_source_observation_durable_job_events",
    },
    {
      workflowName: "catalog.source-observation-bulk-review",
      eventSnapshot: toCatalogMergeCandidateBulkJobEventSnapshot,
    },
  );
  const integrationJobStoreIn = (db: PgQueryable, live = false) =>
    createPostgresDurableJobStore<
      SourceObservationIntegrationJobPayload,
      BulkSourceObservationProgress,
      SourceObservationIntegrationJobResult,
      SourceObservationIntegrationJob
    >(
      db,
      {
        jobsTable: "catalog_source_observation_integration_durable_jobs",
        eventsTable: "catalog_source_observation_integration_job_events",
        notifyChannel: "catalog_source_observation_durable_job_events",
      },
      {
        eventSnapshot: toSourceObservationIntegrationJobEventSnapshot,
        onClaimExhausted: async (queryable, job, reason) => {
          if (job.jobKind === "import") {
            await recordCatalogScopeSyncFailureForLinkedJob(queryable, job, reason, job.updatedAt);
          }
        },
        notificationWaiterPool: live ? deps.notificationWaiterPool : undefined,
      },
    );
  const catalogSyncRunStoreIn = (db: PgQueryable) =>
    createPostgresDurableJobStore<CatalogSyncRunPayload, CatalogSyncRunFanoutProgress, CatalogSyncRunFanoutResult>(
      db,
      {
        jobsTable: "catalog_source_observation_integration_durable_jobs",
        eventsTable: "catalog_source_observation_integration_job_events",
        notifyChannel: "catalog_source_observation_durable_job_events",
      },
      {
        eventSnapshot: toCatalogSyncRunFanoutEventSnapshot,
        notificationWaiterPool: db === deps.db ? deps.notificationWaiterPool : undefined,
      },
    );
  const integrationWorkUnitStoreIn = (db: PgQueryable) =>
    createPostgresDurableJobWorkUnitStore<
      SourceObservationIntegrationJobPayload,
      BulkSourceObservationProgress,
      SourceObservationIntegrationJobResult,
      SourceObservationIntegrationWorkUnitPayload,
      SourceObservationIntegrationJobOutcome,
      SourceObservationIntegrationJob
    >(
      db,
      {
        jobsTable: "catalog_source_observation_integration_durable_jobs",
        eventsTable: "catalog_source_observation_integration_job_events",
        workUnitsTable: "catalog_source_observation_integration_work_units",
        notifyChannel: "catalog_source_observation_durable_job_events",
      },
      {
        workflowName: "catalog.source-observation-integration",
        eventSnapshot: toSourceObservationIntegrationJobEventSnapshot,
      },
    );
  const providerAdapterRegistry = new ProviderAdapterRegistry([
    createReferenceCardsProviderAdapter(),
    createTcgdexProviderAdapter({
      loadActiveProfileVersion: () => requireCatalogImportProfileVersion(profileVersions, "tcgdex"),
    }),
    createTcgplayerProviderAdapter({
      loadProfileVersions: () => profileVersions.listProfileVersions("tcgplayer"),
    }),
    createMtgjsonProviderAdapter(),
    createLorcanajsonProviderAdapter(),
    createLorcastProviderAdapter(),
    createScryfallProviderAdapter(),
    createYgoprodeckProviderAdapter(),
    createYgojsonProviderAdapter(),
    createScrydexOnePieceProviderAdapter({
      credentials: scrydexOnePieceCredentialsFromEnv(),
      profileVersions,
      cacheStore: createPgCatalogProviderOptionQueryCacheStore(deps.db),
      countReader: deps.scopeSyncCountState?.store,
      countEnvironment: deps.scopeSyncCountState?.environment,
      countAccountRevision: deps.scopeSyncCountState?.accountRevision,
      onUsageObserved: deps.scopeSyncCountState?.store.retainUsage,
    }),
  ]);
  const dryRunProofRegistry = createCatalogIntegrationDryRunProofRegistry();

  const mergeCandidates = createSourceObservationMergeCandidateRuntime({ deps, profileVersions });
  const promotionReapply = createSourceObservationPromotionReapplyRuntime({
    deps,
    items,
    referenceData,
    productContents,
    profileVersions,
    rolloutControlPolicy,
    aliasPromotion,
    commandHandler,
  });
  const providerImport = createSourceObservationProviderImportRuntime({
    deps,
    items,
    referenceData,
    aliasCandidateSink,
    commandHandler,
    providerAdapterRegistry,
    mergeCandidates,
  });
  const setNamesIn = (pool?: PgTransactionalPool) =>
    pool &&
    createSetNameRequestRuntime({
      pool,
      storeIn: integrationJobStoreIn,
      mayAdvance: () => rolloutControlPolicy.decide({ capability: "worker-job-processing" }).allowed,
      recheck: createCatalogSetNameRequestRecheck(async (db, job) => {
        const unit = job.payload.scope.ingestionUnitKey;
        const sealed = job.payload.scope.execution === "extension-sealed-products";
        if (
          !unit ||
          String(sealed ? setProductsRequestLine(unit) : catalogSetNamesProductLineId(unit)) !==
            job.payload.scope.productLineId
        )
          return false;
        const profile = sealed
          ? await lockActiveCatalogProviderProfileVersion(db, "tcgplayer", unit)
          : await createCatalogProviderIntegrationProfileVersionStore(db).getActiveProfileVersion("tcgplayer", {
              ingestionUnitKey: unit,
            });
        if (!profile || profile.lifecycle !== "active" || !profile.active || profile.profile.status !== "active")
          return false;
        return (
          !!job.payload.profileSnapshot &&
          integrationProfileSnapshotKey(snapshotCatalogProfileVersion(profile), job.jobId) ===
            integrationProfileSnapshotKey(job.payload.profileSnapshot, job.jobId) &&
          (["import", "provider-transport"] as const).every(
            (capability) =>
              rolloutControlPolicy.decide({
                capability,
                providerKey: "tcgplayer",
                unitKey: unit,
                profileKey: profile.profileKey,
                profileVersion: profile.profileVersion,
                profileLifecycle: profile.lifecycle,
              }).allowed,
          )
        );
      }),
    });
  const counts = deps.scopeSyncCountState?.store;
  function scopeJobsIn(db: PgQueryable, extensionPool?: PgTransactionalPool) {
    const scoped = { ...deps, db };
    const integrationJobStore = integrationJobStoreIn(db, db === deps.db);
    const catalogSyncRunStore = catalogSyncRunStoreIn(db);
    const scopeSyncState = createCatalogScopeSyncStateRuntime({
      deps: scoped,
      profileVersions,
      rolloutControlPolicy,
      providerAdapterRegistry,
      integrationJobStore,
      catalogSyncRunStore,
    });
    const setNames = setNamesIn(extensionPool);
    const integrationJobs = createSourceObservationIntegrationJobRuntime({
      deps: scoped,
      profileVersions,
      rolloutControlPolicy,
      integrationJobStore,
      integrationJobStoreIn,
      integrationWorkUnitStore: integrationWorkUnitStoreIn(db),
      promotionReapply,
      scopeSyncState,
      providerImport,
      setNames,
    });
    return {
      integrationJobStore,
      catalogSyncRunStore,
      scopeSyncState,
      setNames,
      integrationJobs,
      enqueueIntegrationJob: integrationJobs.enqueueIntegrationJob,
      storeBatchImport:
        extensionPool &&
        counts &&
        (<T>(input: Parameters<typeof storeBatchImport>[2], store: (tx: PgQueryable) => Promise<T>) =>
          storeBatchImport(extensionPool, counts, input, store)),
      enqueueSetNames: integrationJobs.enqueueSetNames,
    };
  }
  const jobs = scopeJobsIn(deps.db, deps.extensionObservationPool);
  const { integrationJobStore, scopeSyncState, setNames, integrationJobs } = jobs;
  const catalogSyncRuns = createCatalogSyncRunFanoutRuntime({
    ...jobs,
    browserFanout: deps.extensionObservationPool && {
      pool: deps.extensionObservationPool,
      bind: (fenced) => scopeJobsIn(fenced, fenced),
    },
  });
  const mergeCandidateBulkJobs = createSourceObservationMergeCandidateBulkJobRuntime({
    deps,
    jobStore: mergeCandidateBulkJobStore,
    workUnitStore: withBulkReviewRetryPause(deps.db, mergeCandidateBulkWorkUnitStore),
    mergeCandidates,
    referenceData,
    profileVersions,
    rolloutControlPolicy,
  });
  const bulkReviewJobs = createSourceObservationBulkReviewJobRuntime({
    deps,
    profileVersions,
    rolloutControlPolicy,
    bulkReviewJobStore,
    bulkReviewWorkUnitStore: withBulkReviewRetryPause(deps.db, bulkReviewWorkUnitStore),
    bulkReviewStoresIn,
    commandHandlerIn,
    promotionReapply,
    processNextMergeCandidateBulkJob: mergeCandidateBulkJobs.services.processNextCatalogMergeCandidateBulkJob,
  });
  const integrationEngine = createSourceObservationIntegrationEngineRuntime({
    deps,
    items,
    referenceData,
    productContents,
    profileVersions,
    rolloutControlPolicy,
    providerAdapterRegistry,
    dryRunProofRegistry,
    providerImport,
  });

  const services = bindCatalogProviderServices(
    {
      commandHandler,
      getProviderSendWindow: () => readProviderSendWindow(deps.providerSendRuntime ?? null),
      ...mergeCandidates.services,
      providerAdapterRegistry,
      listTcgdexLanguages: () => {
        assertTcgdexOptionListAllowed(rolloutControlPolicy);
        return listTcgdexLanguagesThroughAdapter(providerAdapterRegistry);
      },
      listTcgdexSeries: ({ languageCode }) => {
        assertTcgdexOptionListAllowed(rolloutControlPolicy);
        return listTcgdexSeriesThroughAdapter(providerAdapterRegistry, { languageCode });
      },
      listTcgdexExpansions: ({ languageCode, seriesId }) => {
        assertTcgdexOptionListAllowed(rolloutControlPolicy);
        return listTcgdexExpansionsThroughAdapter(providerAdapterRegistry, { languageCode, seriesId });
      },
      readTcgdexSetFacts: async ({ languageCode, setId }) => {
        assertTcgdexOptionListAllowed(rolloutControlPolicy);
        const { profile } = await requireCatalogImportProfileVersion(profileVersions, "tcgdex");
        return runProviderSendRequest(
          {
            provider: "tcgdex",
            category: "discovery",
            unitKey: TCGDEX_POKEMON_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
            language: languageCode,
            coordinate: setId,
          },
          () => fetchTcgdexSetFacts({ profile, languageCode, setId }),
        );
      },
      queryIntegrationOptions: (input) =>
        queryProviderIntegrationOptions(
          input,
          deps.db,
          rolloutControlPolicy,
          profileVersions,
          providerAdapterRegistry,
          deps.sourceObservationTelemetry,
        ),
      listIntegrationOptions: (input) => {
        rolloutControlPolicy.assertAllowed({
          capability: "provider-option-query",
          providerKey: input.providerKey,
        });
        return listProviderIntegrationOptions(input, profileVersions, providerAdapterRegistry, rolloutControlPolicy);
      },
      getSelectedOptionAuthoringSchema: async () => loadSelectedOptionAuthoringSchema(deps.db),
      getPromotionTargetAuthoringSchema: async () => loadPromotionTargetAuthoringSchema(deps.db),
      ...integrationEngine.services,
      ...promotionReapply.services,
      ...bulkReviewJobs.services,
      ...mergeCandidateBulkJobs.services,
      getCatalogScopePromotion: (input) => readCatalogScopePromotion(deps.db, input),
      countNewerPromotedCards: (scopeRecordId) => countNewerPromotedCards(deps.db, scopeRecordId),
      isCatalogSetBeingImported: (scopeRecordId) => isCatalogSetBeingImported(deps.db, scopeRecordId),
      ...scopeSyncState.services,
      ...catalogSyncRuns.services,
      ...integrationJobs.services,
      listSourceObservations: (params) => listSourceObservations(deps.db, params),
      listCatalogMergeCandidates: (params) => listCatalogMergeCandidates(deps.db, params),
      listIntegrationScopes: (params) => listSourceObservationIntegrationScopes(deps.db, params),
      pruneSourceObservationJobRetention: async (input = {}) => {
        const completedBefore = input.completedBefore ?? sourceObservationRetentionCutoff(7);
        const [bulkReviewJobsPruned, integrationJobsPruned] = await Promise.all([
          bulkReviewJobStore.pruneTerminalJobs({ completedBefore, limit: input.limit }),
          integrationJobStore.pruneTerminalJobs({ completedBefore, limit: input.limit }),
        ]);

        return { bulkReviewJobs: bulkReviewJobsPruned, integrationJobs: integrationJobsPruned };
      },
      getSourceObservationDetail: (observationId) => getSourceObservationDetail(deps.db, observationId),
      ...(productContents
        ? {
            listProductContentsEvidenceLabels: async () => {
              const [contentTypes, inclusionPolicies] = await Promise.all([
                productContents.listProductContentTypes(),
                productContents.listProductContentInclusionPolicies(),
              ]);
              return { contentTypes, inclusionPolicies };
            },
          }
        : {}),
      projectors,
    },
    deps.providerSendRuntime ?? null,
  );
  return {
    ...services,
    currentCatalogObservationRequest: setNames?.current,
    answerTcgplayerSetNameRequest: setNames?.answer,
    answerTcgplayerSealedRequest: setNames?.answerSealed,
  };
}

function assertTcgdexOptionListAllowed(rolloutControlPolicy: CatalogIntegrationRolloutControlPolicy): void {
  rolloutControlPolicy.assertAllowed({
    capability: "provider-option-query",
    providerKey: "tcgdex",
    unitKey: TCGDEX_POKEMON_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
  });
}

function shouldInvalidateSourceObservationEvent(eventType: string, event: { data: unknown }): boolean {
  if (
    (eventType === "catalog.source-observation.recorded" ||
      eventType === "catalog.source-observation.changed" ||
      eventType === "catalog.source-observation.refreshed") &&
    (hasSourcePayloadChunkCount(event.data) || hasNormalizedEvidenceChunkCount(event.data))
  ) {
    return false;
  }

  if (
    eventType !== "catalog.source-observation.source-payload-chunk-recorded" &&
    eventType !== "catalog.source-observation.normalized-evidence-chunk-recorded"
  ) {
    return true;
  }

  const data = event.data as { chunkIndex?: unknown; chunkCount?: unknown };
  return (
    typeof data.chunkIndex === "number" &&
    typeof data.chunkCount === "number" &&
    data.chunkIndex + 1 === data.chunkCount
  );
}

function hasSourcePayloadChunkCount(value: unknown): boolean {
  return !!value && typeof value === "object" && "sourcePayloadChunkCount" in value;
}

function hasNormalizedEvidenceChunkCount(value: unknown): boolean {
  return !!value && typeof value === "object" && "normalizedEvidenceChunkCount" in value;
}
