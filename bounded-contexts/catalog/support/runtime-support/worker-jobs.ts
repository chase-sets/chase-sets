import type { WorkerRunner } from "@chase-sets/bounded-context-module";
import { refreshProjectionGroupStatuses } from "@chase-sets/bounded-context-runtime";
import { createDurableJobLaneRunners } from "@chase-sets/platform-runtime/worker-jobs";
import { createScheduledJobRunner, type WorkerJobInput } from "@chase-sets/platform-runtime/worker-jobs";
import { DISPLAY_IDENTITY_SOURCE_PROJECTIONS } from "../../features/catalog-items/read-model/display-identity";
import type { DisplayIdentityRecomputeHealth } from "../../features/catalog-items/read-model/display-identity-recompute";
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
    catalog?.items?.getDisplayIdentityRecomputeHealth?.().then((health) => ({
      workflowName: DISPLAY_IDENTITY_RECOMPUTE_JOB,
      summary: displayIdentityJobHealth(catalog.items, health),
    })),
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

function displayIdentityJobHealth(items: CatalogServices["items"], health: DisplayIdentityRecomputeHealth) {
  return {
    ...health,
    latestFailureMessage: health.latestFailureMessage?.slice(0, MAX_FAILURE_MESSAGE_LENGTH) ?? null,
    held: displayIdentityJobHolds.get(items) ?? null,
  };
}

// The job publishes what these projections' rows say. While one replays or is
// behind, its rows can hold old words, and a published fact cannot be taken back.
async function readDisplayIdentityHoldReason(
  runtime: Pick<WorkerJobInput<unknown>["runtime"], "projectionGroups">,
): Promise<string | null> {
  const statuses = await refreshProjectionGroupStatuses({
    projectionGroups: runtime.projectionGroups.filter(
      (group) =>
        group.targetContextName === "catalog" &&
        DISPLAY_IDENTITY_SOURCE_PROJECTIONS.some((projectionName) => projectionName === group.projectionName),
    ),
  });
  const reasons = DISPLAY_IDENTITY_SOURCE_PROJECTIONS.flatMap((projectionName) => {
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
  const items = (services.catalog as CatalogServices | undefined)?.items;
  if (!items || !input.catalogDisplayIdentityRecomputeEnabled) {
    return [];
  }
  const type = DISPLAY_IDENTITY_RECOMPUTE_JOB;
  const readHealth = async () => displayIdentityJobHealth(items, await items.getDisplayIdentityRecomputeHealth());
  let firstPass = true;
  const sourcesAreCurrent = async () => {
    const reason = await readDisplayIdentityHoldReason(runtime);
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
      const health = await readHealth();
      if (health.held) {
        logger.info("Catalog display identity recompute held: a projection it reads is not current.", { type, health });
        return 0;
      }
      logger.info("Catalog display identity recompute sweep completed.", { type, result, health });
      // Failed items are already queued for a retry. Failing the runner as well
      // makes the worker log an error, so they cannot pass unnoticed. An item that
      // fails again with the same error stays visible in `pendingWithError`.
      if (result.newFailures > 0) {
        throw new Error(
          `Catalog display identity recompute has ${result.newFailures} new failure(s). Latest failure: ${health.latestFailureMessage ?? "unknown error"}`,
        );
      }
      return result.processed + result.missing;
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
export function createCatalogBulkJobRunners({
  services,
  config: input,
}: Pick<WorkerJobInput<CreateCatalogBulkJobRunnersConfig>, "services" | "config">): readonly WorkerRunner[] {
  const catalog = services.catalog as CatalogServices | undefined;
  const processNextBulkReviewJob = catalog?.sourceObservations?.processNextBulkReviewJob;
  const processNextIntegrationJob = catalog?.sourceObservations?.processNextIntegrationJob;
  const processNextAuthoringBulkJob = catalog?.authoringBulkJobs?.processNext;

  if (!processNextBulkReviewJob && !processNextIntegrationJob && !processNextAuthoringBulkJob) {
    return [];
  }

  const runners: WorkerRunner[] = [];

  if (processNextBulkReviewJob) {
    runners.push(
      ...createDurableJobLaneRunners({
        workflowName: "catalog.source-observation-bulk-jobs",
        laneCount: input.sourceObservationBulkJobLaneCount,
        runLane: async (lane) => ({
          processed: await processNextBulkReviewJob({
            claimOwnerId: `${input.workerId}:${lane.laneName}`,
            claimTtlMs: input.leaseTtlMs * 4,
            workflowMaxActiveClaims: input.sourceObservationBulkJobWorkflowMaxActiveClaims,
            jobMaxActiveClaims: input.sourceObservationBulkJobMaxActiveClaimsPerJob,
            laneName: lane.laneName,
            signal: lane.runnerContext?.signal,
            throwIfLeaseLost: lane.runnerContext?.throwIfLeaseLost,
          }),
          lastGlobalPosition: "0" as never,
        }),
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
