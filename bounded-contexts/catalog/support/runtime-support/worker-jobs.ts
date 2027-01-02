import type { WorkerRunner } from "@chase-sets/bounded-context-module";
import { refreshProjectionGroupStatuses } from "@chase-sets/bounded-context-runtime";
import { createDurableJobLaneRunners } from "@chase-sets/platform-runtime/worker-jobs";
import { createScheduledJobRunner, type WorkerJobInput } from "@chase-sets/platform-runtime/worker-jobs";
import type { AliasRecomputeHealth } from "../../features/alias-equivalence/read-model/alias-recompute";
import {
  createPromotionReaderWait,
  type ReadPromotionReaderLag,
} from "../../features/source-observations/api/promotion/promotion-reader-wait";
import { DISPLAY_IDENTITY_SOURCE_PROJECTIONS } from "../../features/catalog-items/read-model/display-identity";
import type { CatalogServices } from "../authoring-support/services";

export function createCatalogDurableJobRetentionTasks(
  services: unknown,
  window: () => { completedBefore: Date; limit: number },
): readonly (() => Promise<number>)[] {
  const catalog = services as CatalogServices | undefined;
  const tasks: Array<() => Promise<number>> = [];
  if (catalog?.authoringBulkJobs?.pruneRetention) {
    tasks.push(() => catalog.authoringBulkJobs!.pruneRetention!(window()));
  }
  if (catalog?.sourceObservations?.pruneSourceObservationJobRetention) {
    tasks.push(async () => {
      const result = await catalog.sourceObservations!.pruneSourceObservationJobRetention!({
        ...window(),
      });
      return result.bulkReviewJobs + result.integrationJobs;
    });
  }
  return tasks;
}

export function readCatalogDurableWorkflowStatuses(services: unknown) {
  const catalog = services as CatalogServices | undefined;
  return [
    catalog?.sourceObservations?.getBulkReviewWorkUnitSummary?.().then((summary) => ({
      workflowName: "catalog.source-observation-bulk-review",
      summary,
    })),
    catalog?.sourceObservations?.getIntegrationWorkUnitSummary?.().then((summary) => ({
      workflowName: "catalog.source-observation-integration",
      summary,
    })),
    catalog?.authoringBulkJobs?.getWorkUnitSummary?.().then((summary) => ({
      workflowName: "catalog.authoring-bulk",
      summary,
    })),
    catalog?.items && catalog.catalogAliases
      ? readDisplayIdentityJobHealth(catalog).then((summary) => ({
          workflowName: DISPLAY_IDENTITY_RECOMPUTE_JOB,
          summary,
        }))
      : undefined,
  ];
}

const SYSTEM_CONTEXT = {
  tenantId: "tnt_identity" as never,
  audit: {
    performedByUserId: "usr_identity_system" as never,
    forAccountId: "acc_identity_system" as never,
  },
};

type CreateCatalogProviderScopeRefreshRunnersConfig = Readonly<{
  catalogProviderScopeRefreshIntervalMs: number | null;
}>;
export function createCatalogProviderScopeRefreshRunners({
  services,
  config: input,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreateCatalogProviderScopeRefreshRunnersConfig>,
  "services" | "config" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const catalogProviderScopeDiscovery = (services.catalog as CatalogServices | undefined)?.providerScopeDiscovery;
  const runners: WorkerRunner[] = [];
  if (catalogProviderScopeDiscovery && input.catalogProviderScopeRefreshIntervalMs) {
    runners.push(
      createScheduledJobRunner(
        "catalog.provider-scope-refresh",
        input.catalogProviderScopeRefreshIntervalMs,
        controlPlane,
        async () => {
          const result = await catalogProviderScopeDiscovery.processScheduledRefresh({
            context: SYSTEM_CONTEXT,
            triggeredBy: "schedule",
          });
          logger.info("Catalog provider scope refresh sweep completed.", {
            type: "catalog.provider-scope-refresh",
            result,
          });
          // m72 lesson: scheduled failures must never pass silently. Every
          // provider outcome is recorded on the schedule row first (the
          // scheduled-alerting watch reads those rows), then a failed provider
          // fails the runner so the worker logs an error for this sweep too.
          if (result.failures > 0) {
            const failed = result.providers
              .filter((provider) => provider.status === "failed")
              .map((provider) => `${provider.providerKey}: ${provider.errorMessage ?? "unknown error"}`)
              .join("; ");
            throw new Error(`Catalog provider scope refresh failed for ${result.failures} provider(s): ${failed}`);
          }
          return result.observationsRecorded + result.mappingsProposed;
        },
      ),
    );
  }
  return runners;
}

const DISPLAY_IDENTITY_RECOMPUTE_JOB = "catalog.display-identity-recompute";
// The worker also carries checkout projections, and its scheduled jobs can share
// one slot. Small, time-limited passes with a pause between them leave room for both.
const DISPLAY_IDENTITY_RECOMPUTE_INTERVAL_MS = 60_000;
const DISPLAY_IDENTITY_RECOMPUTE_PASS = { limit: 50, maxDurationMs: 5_000 };
const ALIAS_RECOMPUTE_PASS = { limit: 50, maxDurationMs: 2_000 };
const MAX_FAILURE_MESSAGE_LENGTH = 500;

type DisplayIdentityJobHold = Readonly<{
  /** The first pass this worker process held in a row. */
  since: string;
  checkedAt: string;
  reason: string;
}>;

// Held passes of this process, by the Catalog Item services that the job and the
// status page share. A restart starts the count again.
const displayIdentityJobHolds = new WeakMap<object, DisplayIdentityJobHold>();

type DisplayIdentityJobServices = Pick<CatalogServices, "items" | "catalogAliases">;

async function readDisplayIdentityJobHealth({ items, catalogAliases }: DisplayIdentityJobServices) {
  const [health, itemAliases, referenceRecordAliases] = await Promise.all([
    items.getDisplayIdentityRecomputeHealth(),
    catalogAliases.getCatalogItemAliasRecomputeHealth(),
    catalogAliases.getReferenceRecordAliasRecomputeHealth(),
  ]);
  return {
    ...withBoundedFailureMessage(health),
    itemAliases: withBoundedFailureMessage(itemAliases),
    referenceRecordAliases: withBoundedFailureMessage(referenceRecordAliases),
    held: displayIdentityJobHolds.get(items) ?? null,
  };
}

function withBoundedFailureMessage<THealth extends Pick<AliasRecomputeHealth, "latestFailureMessage">>(
  health: THealth,
): THealth {
  return {
    ...health,
    latestFailureMessage: health.latestFailureMessage?.slice(0, MAX_FAILURE_MESSAGE_LENGTH) ?? null,
  };
}

// A job publishes what these projections' rows say. While one replays or is
// behind, its rows can hold old values, and a published fact cannot be taken back.
async function readSourceHoldReason(
  runtime: Pick<WorkerJobInput<unknown>["runtime"], "projectionGroups">,
  sourceProjections: readonly string[],
): Promise<string | null> {
  const statuses = await refreshProjectionGroupStatuses({
    projectionGroups: runtime.projectionGroups.filter(
      (group) => group.targetContextName === "catalog" && sourceProjections.includes(group.projectionName),
    ),
  });
  const reasons = sourceProjections.flatMap((projectionName) => {
    const status = statuses.find((candidate) => candidate.projectionName === projectionName);
    if (!status) return [`${projectionName}: not mounted in this worker`];
    if (status.caughtUp && !status.revisionStale) return [];
    const state = status.revisionStale ? "waiting for a rebuild" : status.state;
    return [
      `${projectionName}: ${state}, ${status.outstandingEventCount} event(s) outstanding, ${status.blockedStreamCount} blocked`,
    ];
  });
  return reasons.length > 0 ? reasons.join("; ") : null;
}

type CreateCatalogDisplayIdentityRecomputeRunnersConfig = Readonly<{
  catalogDisplayIdentityRecomputeEnabled: boolean;
}>;
export function createCatalogDisplayIdentityRecomputeRunners({
  services,
  config: input,
  controlPlane,
  logger,
  runtime,
}: Pick<
  WorkerJobInput<CreateCatalogDisplayIdentityRecomputeRunnersConfig>,
  "services" | "config" | "controlPlane" | "logger" | "runtime"
>): readonly WorkerRunner[] {
  const catalog = services.catalog as CatalogServices | undefined;
  if (!catalog?.items || !catalog.catalogAliases || !input.catalogDisplayIdentityRecomputeEnabled) {
    return [];
  }
  const { items, catalogAliases } = catalog;
  const type = DISPLAY_IDENTITY_RECOMPUTE_JOB;
  const readHealth = () => readDisplayIdentityJobHealth(catalog);
  let firstPass = true;
  const sourcesAreCurrent = async () => {
    const reason = await readSourceHoldReason(runtime, DISPLAY_IDENTITY_SOURCE_PROJECTIONS);
    if (reason !== null) {
      const checkedAt = new Date().toISOString();
      const since = displayIdentityJobHolds.get(items)?.since ?? checkedAt;
      displayIdentityJobHolds.set(items, { since, checkedAt, reason });
      return false;
    }
    displayIdentityJobHolds.delete(items);
    if (firstPass) {
      logger.info("Catalog display identity recompute queue before the first pass.", {
        type,
        health: await readHealth(),
      });
      firstPass = false;
    }
    return true;
  };
  return [
    createScheduledJobRunner(type, DISPLAY_IDENTITY_RECOMPUTE_INTERVAL_MS, controlPlane, async () => {
      const result = await items.processDisplayIdentityRecomputeBatch(SYSTEM_CONTEXT, {
        ...DISPLAY_IDENTITY_RECOMPUTE_PASS,
        sourcesAreCurrent,
      });
      if (displayIdentityJobHolds.has(items)) {
        logger.info("Catalog display identity recompute held: a projection it reads is not current.", {
          type,
          health: await readHealth(),
        });
        return 0;
      }
      // An alias change queues its target in the transaction that stores it, so the
      // check above covers these two as well.
      const itemAliases = await catalogAliases.processCatalogItemAliasRecomputeBatch(
        SYSTEM_CONTEXT,
        ALIAS_RECOMPUTE_PASS,
      );
      const referenceRecordAliases = await catalogAliases.processReferenceRecordAliasRecomputeBatch(
        SYSTEM_CONTEXT,
        ALIAS_RECOMPUTE_PASS,
      );
      const health = await readHealth();
      logger.info("Catalog display identity recompute sweep completed.", {
        type,
        result: { ...result, itemAliases, referenceRecordAliases },
        health,
      });
      // Failed items are already queued for a retry. Failing the runner as well
      // makes the worker log an error, so they cannot pass unnoticed. An item that
      // fails again with the same error stays visible in `pendingWithError`.
      const failures = [
        { name: "display identity", batch: result, queue: health },
        { name: "item alias", batch: itemAliases, queue: health.itemAliases },
        { name: "reference record alias", batch: referenceRecordAliases, queue: health.referenceRecordAliases },
      ].filter(({ batch }) => batch.newFailures > 0);
      if (failures.length > 0) {
        throw new Error(
          failures
            .map(
              ({ name, batch, queue }) =>
                `Catalog ${name} recompute has ${batch.newFailures} new failure(s). Latest failure: ${queue.latestFailureMessage ?? "unknown error"}`,
            )
            .join(" "),
        );
      }
      return [result, itemAliases, referenceRecordAliases].reduce(
        (total, batch) => total + batch.processed + batch.missing,
        0,
      );
    }),
  ];
}

const PRODUCT_MEASURE_SWEEP_JOB = "catalog.product-measure-sweep";

export function createCatalogProductMeasureSweepRunners({
  services,
  controlPlane,
  logger,
  runtime,
}: Pick<WorkerJobInput<unknown>, "services" | "controlPlane" | "logger" | "runtime">): readonly WorkerRunner[] {
  const productMeasures = (services.catalog as CatalogServices | undefined)?.productMeasures;
  if (!productMeasures) return [];
  const type = PRODUCT_MEASURE_SWEEP_JOB;
  return [
    createScheduledJobRunner(type, 60_000, controlPlane, async () => {
      let held: string | null = null;
      const result = await productMeasures.sweepProductMeasures(SYSTEM_CONTEXT, {
        maxDurationMs: 10_000,
        sourcesAreCurrent: async () => {
          held = await readSourceHoldReason(runtime, [
            "catalog-item-projection",
            "catalog-blueprint-projection",
            "catalog-dimension-projection",
          ]);
          return held === null;
        },
      });
      if (held !== null || result.checked > 0) {
        logger.info("Catalog product measure sweep pass completed.", { type, result, held });
      }
      if (result.failed > 0) {
        throw new Error(
          `Catalog product measure sweep could not publish ${result.failed} item(s). Latest: ${result.lastError}`,
        );
      }
      return result.checked;
    }),
  ];
}

type CreateCatalogBulkJobRunnersConfig = Readonly<{
  sourceObservationBulkJobLaneCount: number;
  workerId: string;
  leaseTtlMs: number;
  sourceObservationBulkJobWorkflowMaxActiveClaims: number;
  sourceObservationBulkJobMaxActiveClaimsPerJob: number;
  sourceObservationIntegrationJobLaneCount: number;
  sourceObservationIntegrationJobWorkflowMaxActiveClaims: number;
  sourceObservationIntegrationJobMaxActiveClaimsPerJob: number;
  catalogAuthoringBulkJobLaneCount: number;
  catalogAuthoringBulkJobWorkflowMaxActiveClaims: number;
  catalogAuthoringBulkJobMaxActiveClaimsPerJob: number;
}>;
const SOURCE_OBSERVATION_BULK_PASS_MS = 2_000;

export function createCatalogBulkJobRunners({
  services,
  config: input,
  ports,
  logger,
}: Pick<
  WorkerJobInput<CreateCatalogBulkJobRunnersConfig>,
  "services" | "config" | "ports" | "logger"
>): readonly WorkerRunner[] {
  const catalog = services.catalog as CatalogServices | undefined;
  const processNextBulkReviewJob = catalog?.sourceObservations?.processNextBulkReviewJob;
  const processNextIntegrationJob = catalog?.sourceObservations?.processNextIntegrationJob;
  const processNextAuthoringBulkJob = catalog?.authoringBulkJobs?.processNext;

  if (!processNextBulkReviewJob && !processNextIntegrationJob && !processNextAuthoringBulkJob) {
    return [];
  }

  const runners: WorkerRunner[] = [];

  if (processNextBulkReviewJob) {
    // One for all lanes of this process. The host says how far the readers are behind, since
    // search and the item pages are another context's.
    const readReaderLag = ports?.readCatalogPromotionReaderLag as ReadPromotionReaderLag | undefined;
    const promotionReaderWait = readReaderLag
      ? createPromotionReaderWait({ readLag: readReaderLag, logger })
      : undefined;
    runners.push(
      ...createDurableJobLaneRunners({
        workflowName: "catalog.source-observation-bulk-jobs",
        laneCount: input.sourceObservationBulkJobLaneCount,
        runLane: async (lane) => {
          // Between two passes every other lane of the group takes a turn, so a pass works through
          // several units, each under its own claim. The runner loop keeps renewing the lane's lease
          // meanwhile and aborts the signal when it is lost.
          const signal = lane.runnerContext?.signal;
          const passEndsAt = performance.now() + Math.min(SOURCE_OBSERVATION_BULK_PASS_MS, input.leaseTtlMs / 2);
          let processed = 0;
          let handled: number;
          do {
            handled = await processNextBulkReviewJob({
              claimOwnerId: `${input.workerId}:${lane.laneName}`,
              claimTtlMs: input.leaseTtlMs * 4,
              workflowMaxActiveClaims: input.sourceObservationBulkJobWorkflowMaxActiveClaims,
              jobMaxActiveClaims: input.sourceObservationBulkJobMaxActiveClaimsPerJob,
              laneName: lane.laneName,
              promotionReaderWait,
              signal,
              throwIfLeaseLost: lane.runnerContext?.throwIfLeaseLost,
            });
            processed += handled;
          } while (handled > 0 && !signal?.aborted && performance.now() < passEndsAt);
          return { processed, lastGlobalPosition: "0" as never };
        },
      }),
    );
  }

  if (processNextIntegrationJob) {
    runners.push(
      ...createDurableJobLaneRunners({
        workflowName: "catalog.source-observation-integration-jobs",
        laneCount: input.sourceObservationIntegrationJobLaneCount,
        runLane: async (lane) => ({
          processed: await processNextIntegrationJob({
            claimOwnerId: `${input.workerId}:${lane.laneName}`,
            claimTtlMs: input.leaseTtlMs * 4,
            workflowMaxActiveClaims: input.sourceObservationIntegrationJobWorkflowMaxActiveClaims,
            jobMaxActiveClaims: input.sourceObservationIntegrationJobMaxActiveClaimsPerJob,
            laneName: lane.laneName,
            signal: lane.runnerContext?.signal,
            throwIfLeaseLost: lane.runnerContext?.throwIfLeaseLost,
          }),
          lastGlobalPosition: "0" as never,
        }),
      }),
    );
  }

  if (processNextAuthoringBulkJob && catalog) {
    runners.push(
      ...createDurableJobLaneRunners({
        workflowName: "catalog.authoring-bulk-jobs",
        laneCount: input.catalogAuthoringBulkJobLaneCount,
        runLane: async (lane) => ({
          processed: (await processNextAuthoringBulkJob({
            claimOwnerId: `${input.workerId}:${lane.laneName}`,
            claimTtlMs: input.leaseTtlMs * 4,
            services: catalog,
            workflowMaxActiveClaims: input.catalogAuthoringBulkJobWorkflowMaxActiveClaims,
            jobMaxActiveClaims: input.catalogAuthoringBulkJobMaxActiveClaimsPerJob,
            laneName: lane.laneName,
            signal: lane.runnerContext?.signal,
            throwIfLeaseLost: lane.runnerContext?.throwIfLeaseLost,
          }))
            ? 1
            : 0,
          lastGlobalPosition: "0" as never,
        }),
      }),
    );
  }

  return runners;
}
