import { retainProviderSendJobBinding, runProviderSendJob } from "./providers/provider-send-runtime";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { isDurableJobHandoffError } from "@chase-sets/platform-runtime/durable-job-store";
import {
  refuseDurableJobWorkUnitWhoseClaimsRanOut,
  type DurableJobWorkUnitRecord,
} from "@chase-sets/platform-runtime/durable-job-work-units";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import { refusePromotionDuringSetImport } from "./source-observation-set-imports";
import { isPassingConflict } from "./bulk-review-retry";
import { isConcurrentChange } from "../../../support/runtime-support/concurrent-change";
import { isSetReferenceSourceObservationNormalized } from "../domain/domain";
import {
  getSourceObservationDetail,
  listSourceObservationIdsForReapply,
  listSourceObservationIdsForPromotion,
  lockSourceObservationsForPromotion,
  type SourceObservationFilterScope,
} from "../read-model/queries";
import {
  sourceObservationPromotionPreviewToken,
  type SourceObservationPromotionConfirmation,
} from "./promotion/promotion-preview-token";
import {
  assertCatalogIntegrationProfileUnitAllowed,
  type CatalogIntegrationRolloutControlPolicy,
} from "./governance/catalog-integration-rollout-controls";
import type {
  CatalogProviderIntegrationProfileVersionReader,
  BulkSourceObservationProgress,
  SourceObservationBulkJobResult,
  SourceObservationBulkJob,
  SourceObservationBulkWorkUnitPayload,
  SourceObservationBulkWorkUnitResult,
  SourceObservationReapplyProfileMode,
  SourceObservationIntegrationProfileSnapshot,
  SourceObservationBulkJobAction,
  SourceObservationPromotionOutcomeRecord,
  SourceObservationJobRunContext,
  BulkReviewJobServices,
  SourceObservationCommandServices,
  SourceObservationBulkReviewJobStore,
  SourceObservationBulkReviewWorkUnitStore,
} from "./source-observation-runtime-contracts";
import {
  recordBulkReviewWorkUnitTelemetry,
  recordBulkReviewControlPlaneTelemetry,
} from "./providers/provider-option-queries";
import { normalizeReapplyProfileMode } from "./governance/catalog-integration-control-plane-readiness";
import {
  jobMatchesContext,
  toSourceObservationBulkJob,
  uniqueObservationIds,
  bulkProgress,
  summarizePromotionOutcomes,
  summarizeReapplyOutcomes,
  normalizeBulkJobScope,
  isJobRunCancelled,
  toClaimedSourceObservationBulkJobFromWorkUnitClaim,
  throwIfJobRunCancelled,
  createSourceObservationWorkUnitSideEffectRunner,
  failedBulkWorkUnitOutcome,
  workUnitTerminalState,
  requireSourceObservationJobClaim,
  SourceObservationJobCancelledError,
  bulkResultOutcomes,
  isReapplyOutcome,
  isPromotionOutcome,
  parseJsonField,
  formatDateLike,
  toSourceObservationJobEvent,
  type ClaimedSourceObservationBulkJob,
  promotionOutcomeFromLastEvent,
} from "./source-observation-job-serialization";
import {
  commonProfileSnapshot,
  requireBulkJobReapplyProfileMode,
  requireCatalogPromotionProfileVersion,
  requireCatalogReapplyActiveProfileVersion,
  requireReferenceDataPromotionProfileVersion,
  snapshotCatalogReapplyProfileVersion,
} from "./source-observation-promotion-execution";
import {
  observationReviewFailureReason,
  type ObservationReviewAction,
  type SourceObservationPromotionReapplyRuntime,
} from "./source-observation-promotion-reapply-runtime";
import { sourceObservationStreamId } from "./source-observation-stream-identity";
import { bulkReviewProgressWhileUnitsAreOpen } from "./source-observation-bulk-review-progress";

const sourceObservationBulkJobKinds: readonly SourceObservationBulkJobAction[] = [
  "promote",
  "reject",
  "defer",
  "reapply",
];

/** How long a job's units may still be on their way: a release before this one wrote the job first. */
const missingWorkUnitGraceMs = 5 * 60_000;

/** With the pauses between them, nine minutes. */
const maxReviewAttempts = 15;

const defaultReviewReasons: Readonly<Record<ObservationReviewAction, string>> = {
  reject: "Rejected during review.",
  defer: "Deferred during review.",
};

function isReviewAction(action: SourceObservationBulkJobAction): action is ObservationReviewAction {
  return action === "reject" || action === "defer";
}

function isSourceObservationBulkJobKind(jobKind: string): boolean {
  return (sourceObservationBulkJobKinds as readonly string[]).includes(jobKind);
}

type BulkReviewStores = Readonly<{
  jobStore: SourceObservationBulkReviewJobStore;
  workUnitStore: SourceObservationBulkReviewWorkUnitStore;
}>;

/** Where an enqueue reads its selection and writes its job: the pool, or one transaction's client. */
type BulkReviewWriter = BulkReviewStores & Readonly<{ db: PgQueryable }>;

type BulkReviewJobInput = Readonly<{
  action: SourceObservationBulkJobAction;
  observationIds?: readonly string[];
  scope?: SourceObservationFilterScope;
  reason?: string | null;
  reapplyProfileMode?: SourceObservationReapplyProfileMode | null;
  promoteAsDraft?: boolean;
  context: EventStoreContext;
}>;

function isTransactionalPool(db: PgQueryable): db is PgTransactionalPool {
  return typeof (db as { connect?: unknown }).connect === "function";
}

export type SourceObservationBulkReviewJobRuntimeDeps = Readonly<{
  deps: CatalogRuntimeDeps;
  profileVersions: CatalogProviderIntegrationProfileVersionReader;
  rolloutControlPolicy: CatalogIntegrationRolloutControlPolicy;
  bulkReviewJobStore: SourceObservationBulkReviewJobStore;
  bulkReviewWorkUnitStore: SourceObservationBulkReviewWorkUnitStore;
  /**
   * The same two stores writing through `db`, one transaction's client: a
   * promotion admission enqueues in the transaction whose reads it checked.
   */
  bulkReviewStoresIn: (db: PgQueryable) => BulkReviewStores;
  /** Source Observation commands that read and append on one transaction's client. */
  commandHandlerIn: (client: PgQueryable) => SourceObservationCommandServices["commandHandler"];
  promotionReapply: Pick<
    SourceObservationPromotionReapplyRuntime,
    "previewPromotionSelection" | "promoteObservationIds" | "reapplyObservationIds" | "planObservationReview"
  >;
  /** Additive Catalog Merge Candidate scope jobs, claimed when no observation unit is claimable. */
  processNextMergeCandidateBulkJob?: BulkReviewJobServices["processNextBulkReviewJob"];
}>;

/**
 * Bulk-review durable job facet: enqueue, claim, and drive the work units that
 * apply the bulk promote/reapply/reject/defer actions owned by the
 * promotion/reapply runtime.
 */
export function createSourceObservationBulkReviewJobRuntime({
  deps,
  profileVersions,
  rolloutControlPolicy,
  bulkReviewJobStore,
  bulkReviewWorkUnitStore,
  bulkReviewStoresIn,
  commandHandlerIn,
  promotionReapply,
  processNextMergeCandidateBulkJob,
}: SourceObservationBulkReviewJobRuntimeDeps) {
  const { promoteObservationIds, reapplyObservationIds, planObservationReview } = promotionReapply;
  const pooled: BulkReviewWriter = {
    db: deps.db,
    jobStore: bulkReviewJobStore,
    workUnitStore: bulkReviewWorkUnitStore,
  };

  function enqueueBulkReviewJob(input: BulkReviewJobInput): Promise<SourceObservationBulkJob> {
    return enqueueBulkReviewJobIn(pooled, input);
  }

  /**
   * Admits a bulk promotion only while the preview the operator confirmed
   * still describes it, and atomically: one repeatable-read transaction locks
   * the selected rows, previews them, compares that preview's token with
   * `previewToken`, and enqueues the job and its units from the same rows. A
   * missing or stale token, or a selected row changed while the admission
   * held its snapshot, admits nothing and answers null.
   */
  async function admitBulkPromotionJob(input: {
    observationIds: readonly string[];
    scope?: SourceObservationFilterScope;
    promoteAsDraft: boolean;
    previewToken: string;
    confirmation: SourceObservationPromotionConfirmation;
    context: EventStoreContext;
  }): Promise<SourceObservationBulkJob | null> {
    rolloutControlPolicy.assertAllowed({ capability: "promotion", providerKey: input.scope?.provider });
    if (!input.previewToken) {
      return null;
    }
    if (!isTransactionalPool(deps.db)) {
      throw new Error("A bulk promotion admission needs a transactional database pool.");
    }
    const observationIds = uniqueObservationIds(input.observationIds);
    const selection = observationIds.length > 0 ? { observationIds } : { scope: input.scope ?? {} };
    try {
      return await withPgTransaction(
        deps.db,
        async (client) => {
          await lockSourceObservationsForPromotion(client, selection);
          const preview = await promotionReapply.previewPromotionSelection(
            selection,
            { promoteAsDraft: input.promoteAsDraft, validationAfter: null },
            client,
          );
          const expected = sourceObservationPromotionPreviewToken(
            observationIds.length > 0 ? { observationIds } : { scope: preview.scope },
            preview,
            input.confirmation,
          );
          if (expected !== input.previewToken) {
            return null;
          }
          return enqueueBulkReviewJobIn(
            { db: client, ...bulkReviewStoresIn(client) },
            {
              action: "promote",
              observationIds,
              scope: input.scope,
              promoteAsDraft: input.promoteAsDraft,
              context: input.context,
            },
          );
        },
        { isolationLevel: "repeatable read" },
      );
    } catch (error) {
      // A selected row another transaction changed while this one held it.
      if (isConcurrentChange(error)) {
        return null;
      }
      throw error;
    }
  }

  async function enqueueBulkReviewJobIn(
    writer: BulkReviewWriter,
    input: BulkReviewJobInput,
  ): Promise<SourceObservationBulkJob> {
    if (input.action === "promote") {
      rolloutControlPolicy.assertAllowed({ capability: "promotion", providerKey: input.scope?.provider });
    }
    if (input.action === "reapply") {
      rolloutControlPolicy.assertAllowed({ capability: "reapply", providerKey: input.scope?.provider });
    }
    const observationIds = uniqueObservationIds(input.observationIds ?? []);
    const selectionMode = observationIds.length > 0 ? "ids" : "filter";
    const scope = selectionMode === "filter" ? normalizeBulkJobScope(input.scope ?? {}) : {};
    const reapplyProfileMode =
      input.action === "reapply"
        ? (normalizeReapplyProfileMode(input.reapplyProfileMode) ?? "current-active-profile")
        : null;
    const jobId = createId("job");
    const unitObservationIds =
      selectionMode === "ids"
        ? observationIds
        : await listSourceObservationIdsForBulkAction(writer.db, input.action, scope);
    if (input.action === "promote") {
      await refusePromotionDuringSetImport(writer.db, { observationIds: unitObservationIds });
    }
    const unitProfileSnapshots =
      input.action === "reapply" && reapplyProfileMode === "current-active-profile" && selectionMode === "ids"
        ? await snapshotSelectedReapplyProfiles(unitObservationIds)
        : new Map<string, SourceObservationIntegrationProfileSnapshot | null>();
    // Id selections may span units, so each work unit enforces its own resolved
    // profile unit at execution; a filter reapply applies one active profile.
    const filterReapplyProfileVersion =
      input.action === "reapply" && reapplyProfileMode === "current-active-profile" && selectionMode === "filter"
        ? await requireCatalogReapplyActiveProfileVersion(profileVersions, scope.provider, null)
        : null;
    if (filterReapplyProfileVersion) {
      assertCatalogIntegrationProfileUnitAllowed(rolloutControlPolicy, "reapply", filterReapplyProfileVersion);
    }
    const profileSnapshot =
      input.action === "reapply" && reapplyProfileMode === "current-active-profile"
        ? filterReapplyProfileVersion
          ? snapshotCatalogReapplyProfileVersion(filterReapplyProfileVersion)
          : commonProfileSnapshot([...unitProfileSnapshots.values()])
        : null;
    // The explicit draft choice binds only to promote jobs; it is never inferred.
    const promoteAsDraft = input.action === "promote" && input.promoteAsDraft === true;
    const progress = bulkProgress(0, unitObservationIds.length, null, null, "queued");
    const write = async ({ db, jobStore, workUnitStore }: BulkReviewWriter) => {
      await retainProviderSendJobBinding(db === deps.db ? deps : { ...deps, db }, jobId);
      const job = await jobStore.enqueue({
        jobId,
        jobKind: input.action,
        payload: {
          action: input.action,
          selectionMode,
          observationIds,
          scope,
          reason: input.reason?.trim() || null,
          profileSnapshot,
          reapplyProfileMode,
          promoteAsDraft,
        },
        progress,
        eventContext: input.context,
      });
      await workUnitStore.enqueue({
        jobId,
        units: unitObservationIds.map((observationId) => ({
          unitId: observationId,
          unitKind: input.action,
          payload: {
            observationId,
            profileSnapshot: unitProfileSnapshots.get(observationId) ?? profileSnapshot,
            reapplyProfileMode,
            promoteAsDraft,
          },
        })),
      });
      return toSourceObservationBulkJob(job);
    };

    // One transaction, so no worker meets a job whose units are still to come.
    return writer === pooled && isTransactionalPool(deps.db)
      ? withPgTransaction(deps.db, (client) => write({ db: client, ...bulkReviewStoresIn(client) }))
      : write(writer);
  }

  async function snapshotSelectedReapplyProfiles(
    observationIds: readonly string[],
  ): Promise<Map<string, SourceObservationIntegrationProfileSnapshot | null>> {
    const snapshots = new Map<string, SourceObservationIntegrationProfileSnapshot | null>();
    const profilesByProvider = new Map<string, SourceObservationIntegrationProfileSnapshot>();

    for (const observationId of observationIds) {
      const observation = await getSourceObservationDetail(deps.db, observationId);
      if (!observation) {
        snapshots.set(observationId, null);
        continue;
      }

      const providerKey = observation.provider_key.trim().toLowerCase();
      const cacheKey = `${providerKey}:${observation.normalized.kind}`;
      let snapshot = profilesByProvider.get(cacheKey);
      if (!snapshot) {
        const { normalized } = observation;
        snapshot = snapshotCatalogReapplyProfileVersion(
          isSetReferenceSourceObservationNormalized(normalized)
            ? await requireReferenceDataPromotionProfileVersion(profileVersions, providerKey, normalized)
            : await requireCatalogPromotionProfileVersion(profileVersions, providerKey, normalized),
        );
        profilesByProvider.set(cacheKey, snapshot);
      }
      snapshots.set(observationId, snapshot);
    }

    return snapshots;
  }

  async function processNextBulkReviewJob(
    input: {
      claimOwnerId: string;
      claimTtlMs: number;
      workflowMaxActiveClaims?: number;
      jobMaxActiveClaims?: number;
      laneName?: string | null;
    } & SourceObservationJobRunContext,
  ): Promise<number> {
    if (isJobRunCancelled(input)) {
      return 0;
    }

    const claimedAtMs = performance.now();
    const claimResult = await bulkReviewWorkUnitStore.claimNext({
      claimOwnerId: input.claimOwnerId,
      claimTtlMs: input.claimTtlMs,
      workflowMaxActiveClaims: input.workflowMaxActiveClaims ?? 1,
      jobMaxActiveClaims: input.jobMaxActiveClaims ?? 1,
      jobKinds: sourceObservationBulkJobKinds,
      laneName: input.laneName ?? null,
    });
    if (!claimResult.claim) {
      const mergeCandidateProcessed = (await processNextMergeCandidateBulkJob?.(input)) ?? 0;
      if (mergeCandidateProcessed > 0) {
        return mergeCandidateProcessed;
      }
      const reconciled = await reconcileTerminalBulkReviewJobs();
      return reconciled > 0 ? reconciled : 0;
    }
    const claim = claimResult.claim;
    const job = toSourceObservationBulkJob(claim.job);

    const recordOutcome = async (
      workUnitStore: SourceObservationBulkReviewWorkUnitStore,
      state: "completed" | "failed" | "skipped",
      outcome: SourceObservationBulkWorkUnitResult,
    ) => {
      await requireSourceObservationJobClaim(
        workUnitStore.recordTerminal({
          jobId: claim.job.jobId,
          unitId: claim.unit.unitId,
          claimOwnerId: claim.claimOwnerId,
          claimToken: claim.claimToken,
          state,
          unitResult: outcome,
          errorMessage: outcome.reason,
          parentProgress: job.progress,
          parentResult: job.result,
          resolveParentUpdate: (queryable) => bulkReviewParentUpdateAfterWorkUnit(queryable, job, outcome),
        }),
      );
    };
    const mayRunAgain = (error: unknown) =>
      isReviewAction(job.action) && isPassingConflict(error) && claim.unit.attemptCount < maxReviewAttempts;

    // Records what became of the observation. A review stores its event and the end
    // of its unit in one transaction, so a worker that loses the unit stores neither
    // and the next one decides anew. The event comes last, because every other append
    // waits from then until the transaction ends.
    const reviewObservation = async (
      action: ObservationReviewAction,
      claimed: ClaimedSourceObservationBulkJob,
      observationId: string,
    ): Promise<SourceObservationBulkWorkUnitResult> => {
      try {
        const review = await planObservationReview({
          action,
          observationId,
          reason: claimed.reason ?? defaultReviewReasons[action],
        });
        throwIfJobRunCancelled(input);
        const { command, outcome } = review;
        if (!command) {
          await recordOutcome(bulkReviewWorkUnitStore, workUnitTerminalState(outcome), outcome);
          return outcome;
        }
        if (!isTransactionalPool(deps.db)) {
          throw new Error("A bulk review needs a transactional database pool.");
        }
        await withPgTransaction(deps.db, async (client) => {
          await recordOutcome(bulkReviewStoresIn(client).workUnitStore, workUnitTerminalState(outcome), outcome);
          await commandHandlerIn(client)({
            streamId: sourceObservationStreamId(observationId),
            command,
            context: claimed.eventContext,
          });
        });
        return outcome;
      } catch (error) {
        if (
          error instanceof SourceObservationJobCancelledError ||
          isDurableJobHandoffError(error, input) ||
          mayRunAgain(error)
        ) {
          throw error;
        }
        const outcome = failedBulkWorkUnitOutcome(action, observationId, observationReviewFailureReason(action, error));
        await recordOutcome(bulkReviewWorkUnitStore, "failed", outcome);
        return outcome;
      }
    };

    const promoteOrReapplyObservation = async (
      claimed: ClaimedSourceObservationBulkJob,
      observationId: string,
    ): Promise<SourceObservationBulkWorkUnitResult> => {
      const runBulkReviewSideEffect = createSourceObservationWorkUnitSideEffectRunner(bulkReviewWorkUnitStore, claim, {
        signal: input.signal,
        throwIfLeaseLost: input.throwIfLeaseLost,
        claimTtlMs: input.claimTtlMs,
        claimedAtMs,
      });
      const context = claimed.eventContext;
      const itemResult =
        claimed.action === "reapply"
          ? await reapplyObservationIds({
              observationIds: [observationId],
              context,
              runReapplyObservation: runBulkReviewSideEffect,
              reapplyProfileMode: requireBulkJobReapplyProfileMode(
                claim.unit.payload.reapplyProfileMode ?? claimed.reapplyProfileMode,
                claimed.jobId,
              ),
              profileSnapshot: claim.unit.payload.profileSnapshot ?? claimed.profileSnapshot,
            })
          : await promoteObservationIds({
              observationIds: [observationId],
              context,
              runPromoteObservation: runBulkReviewSideEffect,
              promoteAsDraft: (claim.unit.payload.promoteAsDraft ?? claimed.promoteAsDraft) === true,
            });
      return itemResult.outcomes[0] ?? failedBulkWorkUnitOutcome(claimed.action, observationId, "No outcome.");
    };

    try {
      const claimed = toClaimedSourceObservationBulkJobFromWorkUnitClaim(claim);
      throwIfJobRunCancelled(input);
      refuseDurableJobWorkUnitWhoseClaimsRanOut(
        claim,
        isReviewAction(job.action) ? observationReviewFailureReason(job.action, null) : "Bulk review job failed.",
      );

      const { action } = claimed;
      const [observationId] = uniqueObservationIds([claim.unit.payload.observationId]);
      let outcome: SourceObservationBulkWorkUnitResult;
      if (isReviewAction(action) && observationId) {
        outcome = await runProviderSendJob(deps, claimed.jobId, () =>
          reviewObservation(action, claimed, observationId),
        );
      } else {
        outcome = isReviewAction(action)
          ? failedBulkWorkUnitOutcome(action, claim.unit.payload.observationId, "No outcome.")
          : await runProviderSendJob(deps, claimed.jobId, () =>
              promoteOrReapplyObservation(claimed, claim.unit.payload.observationId),
            );
        throwIfJobRunCancelled(input);
        await recordOutcome(bulkReviewWorkUnitStore, workUnitTerminalState(outcome), outcome);
      }
      recordBulkReviewWorkUnitTelemetry(
        deps.sourceObservationTelemetry,
        claimed.action,
        workUnitTerminalState(outcome),
      );
      recordBulkReviewControlPlaneTelemetry(deps.sourceObservationTelemetry, claimed, outcome);
      return 1;
    } catch (error) {
      if (
        error instanceof SourceObservationJobCancelledError ||
        isDurableJobHandoffError(error, input) ||
        mayRunAgain(error)
      ) {
        await bulkReviewWorkUnitStore.releaseClaim({
          jobId: claim.job.jobId,
          unitId: claim.unit.unitId,
          claimOwnerId: claim.claimOwnerId,
          claimToken: claim.claimToken,
        });
        recordBulkReviewWorkUnitTelemetry(
          deps.sourceObservationTelemetry,
          job.action,
          error instanceof SourceObservationJobCancelledError ? "cancelled" : "released",
        );
        return 0;
      }

      const outcome = failedBulkWorkUnitOutcome(
        job.action,
        claim.unit.payload.observationId,
        error instanceof Error ? error.message : "Bulk review job failed.",
      );
      await recordOutcome(bulkReviewWorkUnitStore, "failed", outcome);
      recordBulkReviewWorkUnitTelemetry(deps.sourceObservationTelemetry, job.action, "failed");
      recordBulkReviewControlPlaneTelemetry(deps.sourceObservationTelemetry, job, outcome);
      return 1;
    }
  }

  async function reconcileTerminalBulkReviewJobs(): Promise<number> {
    const activeJobs = await bulkReviewJobStore.listActive({ jobKinds: sourceObservationBulkJobKinds });
    let reconciled = 0;
    for (const rawJob of activeJobs) {
      const summary = await bulkReviewWorkUnitStore.summarize({ jobId: rawJob.jobId });
      if (summary.queued > 0 || summary.running > 0 || summary.expiredClaims > 0) {
        continue;
      }

      const job = toSourceObservationBulkJob(rawJob);
      // Units are written all at once, so a job that asked for some and has none was
      // never given them. It must not read as completed with nothing done.
      if (summary.total === 0 && job.progress.total > 0 && bulkResultOutcomes(job.result).length === 0) {
        if (Date.parse(job.createdAt) > Date.now() - missingWorkUnitGraceMs) {
          continue;
        }
        const failed = await bulkReviewJobStore.cancel({
          jobId: job.jobId,
          progress: { ...job.progress, phase: "failed" },
          errorMessage: "Source Observation bulk job is missing enumerated work units.",
        });
        if (failed) {
          reconciled += 1;
          recordBulkReviewWorkUnitTelemetry(deps.sourceObservationTelemetry, job.action, "failed");
        }
        continue;
      }

      const parentUpdate = await bulkReviewParentUpdateFromWorkUnits(deps.db, job);
      if (!parentUpdate.completeJob) {
        continue;
      }

      const completed = await bulkReviewWorkUnitStore.reconcileTerminalParent({
        jobId: job.jobId,
        parentProgress: parentUpdate.parentProgress,
        parentResult: parentUpdate.parentResult,
        completeJob: true,
        resolveParentUpdate: (queryable) => bulkReviewParentUpdateFromWorkUnits(queryable, job),
      });
      if (completed) {
        reconciled += 1;
        recordBulkReviewWorkUnitTelemetry(deps.sourceObservationTelemetry, job.action, "reconciled");
      }
    }

    return reconciled;
  }

  async function listSourceObservationIdsForBulkAction(
    db: PgQueryable,
    action: SourceObservationBulkJobAction,
    scope: SourceObservationFilterScope,
  ): Promise<readonly string[]> {
    return action === "reapply"
      ? listSourceObservationIdsForReapply(db, scope)
      : listSourceObservationIdsForPromotion(db, scope);
  }

  // What the job says once one of its units ended.
  async function bulkReviewParentUpdateAfterWorkUnit(
    queryable: PgQueryable,
    job: SourceObservationBulkJob,
    ended: SourceObservationBulkWorkUnitResult,
  ) {
    const stored = await bulkReviewProgressWhileUnitsAreOpen(queryable, job.jobId);
    return stored
      ? {
          parentProgress: bulkProgress(stored.completed + 1, stored.total, null, ended.status),
          completeJob: false,
        }
      : bulkReviewParentUpdateFromWorkUnits(queryable, job);
  }

  async function bulkReviewParentUpdateFromWorkUnits(
    queryable: PgQueryable,
    job: SourceObservationBulkJob,
  ): Promise<
    Readonly<{
      parentProgress: BulkSourceObservationProgress;
      parentResult: SourceObservationBulkJobResult;
      completeJob: boolean;
    }>
  > {
    const units = await listBulkReviewWorkUnitsForJob(queryable, job.jobId);
    const unitIds = new Set(units.map((unit) => unit.unitId));
    const carriedOutcomes = bulkResultOutcomes(job.result).filter((outcome) => !unitIds.has(outcome.observationId));
    const unitOutcomes = units
      .filter((unit) => unit.state === "completed" || unit.state === "failed" || unit.state === "skipped")
      .flatMap((unit) => (unit.result ? [unit.result] : []));
    const outcomes = [...carriedOutcomes, ...unitOutcomes];
    const allUnitsTerminal = units.every(
      (unit) => unit.state === "completed" || unit.state === "failed" || unit.state === "skipped",
    );
    const resolvedTotal = Math.max(carriedOutcomes.length + units.length, outcomes.length);
    const total = allUnitsTerminal ? resolvedTotal : Math.max(job.progress.total, resolvedTotal);
    const completeJob = outcomes.length >= total && allUnitsTerminal;
    const latestOutcome = outcomes[outcomes.length - 1] ?? null;
    const parentProgress = bulkProgress(
      outcomes.length,
      total,
      null,
      latestOutcome?.status ?? null,
      completeJob ? "completed" : "processing",
    );
    const parentResult =
      job.action === "reapply"
        ? summarizeReapplyOutcomes(total, outcomes.filter(isReapplyOutcome))
        : summarizePromotionOutcomes(total, outcomes.filter(isPromotionOutcome));

    return { parentProgress, parentResult, completeJob };
  }

  async function listBulkReviewWorkUnitsForJob(
    queryable: PgQueryable,
    jobId: string,
  ): Promise<
    readonly DurableJobWorkUnitRecord<SourceObservationBulkWorkUnitPayload, SourceObservationBulkWorkUnitResult>[]
  > {
    const result = await queryable.query<{
      unit_id: string;
      unit_kind: string;
      state: "queued" | "running" | "completed" | "failed" | "skipped";
      payload: unknown;
      result: unknown;
      error_message: string | null;
      claim_owner_id: string | null;
      claim_token: string | null;
      claimed_until: Date | string | null;
      attempt_count: number | string;
      created_at: Date | string;
      updated_at: Date | string;
      completed_at: Date | string | null;
    }>(
      `SELECT unit_id,
              unit_kind,
              state,
              payload,
              result,
              error_message,
              claim_owner_id,
              claim_token,
              claimed_until,
              attempt_count,
              created_at,
              updated_at,
              completed_at
       FROM catalog_source_observation_bulk_review_work_units
       WHERE job_id = $1
       ORDER BY created_at ASC, unit_id ASC`,
      [jobId],
    );

    return result.rows.map((row) => ({
      jobId,
      unitId: row.unit_id,
      unitKind: row.unit_kind,
      state: row.state,
      payload: parseJsonField(row.payload, "work unit payload"),
      result: row.result == null ? null : parseJsonField(row.result, "work unit result"),
      errorMessage: row.error_message,
      claimOwnerId: row.claim_owner_id,
      claimToken: row.claim_token,
      claimedUntil: row.claimed_until == null ? null : formatDateLike(row.claimed_until),
      attemptCount: Number(row.attempt_count),
      createdAt: formatDateLike(row.created_at),
      updatedAt: formatDateLike(row.updated_at),
      completedAt: row.completed_at == null ? null : formatDateLike(row.completed_at),
    }));
  }

  /** A job that has ended stores no later event, so its last event says how it ended. */
  async function readPromotionOutcome(jobId: string): Promise<SourceObservationPromotionOutcomeRecord | null> {
    const result = await deps.db.query<{
      sequence: number | string;
      snapshot: unknown;
      created_at: Date | string;
    }>(
      `SELECT sequence, snapshot, created_at
       FROM catalog_source_observation_bulk_review_job_events
       WHERE job_id = $1
       ORDER BY sequence DESC
       LIMIT 1`,
      [jobId],
    );
    const last = result.rows[0];
    return last
      ? promotionOutcomeFromLastEvent(jobId, {
          sequence: Number(last.sequence),
          job: parseJsonField(last.snapshot, "event snapshot"),
          createdAt: formatDateLike(last.created_at),
        })
      : null;
  }

  const services: BulkReviewJobServices = {
    enqueueBulkReviewJob,
    admitBulkPromotionJob,
    getBulkReviewJob: async (jobId, context) => {
      const job = await bulkReviewJobStore.get(jobId);
      // The tables also hold Catalog Merge Candidate scope jobs, whose payload is
      // not an observation job; those read through their own service.
      if (job && (!isSourceObservationBulkJobKind(job.jobKind) || (context && !jobMatchesContext(job, context)))) {
        return null;
      }
      return job ? toSourceObservationBulkJob(job) : null;
    },
    listBulkReviewJobEvents: async (jobId, afterSequence = 0) =>
      (await bulkReviewJobStore.listEvents(jobId, afterSequence)).map(toSourceObservationJobEvent),
    getBulkReviewPromotionOutcome: readPromotionOutcome,
    waitForBulkReviewJobEvents: (jobId, signal) => bulkReviewJobStore.waitForEvents({ jobId, signal }),
    listActiveBulkReviewJobs: async ({ context }) =>
      (await bulkReviewJobStore.listActive({ jobKinds: sourceObservationBulkJobKinds }))
        .filter((job) => jobMatchesContext(job, context))
        .map(toSourceObservationBulkJob),
    processNextBulkReviewJob,
    getBulkReviewWorkUnitSummary: (input = {}) => bulkReviewWorkUnitStore.summarize({ jobId: input.jobId ?? null }),
  };

  return { services };
}
