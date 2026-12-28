import type { WorkerRunner } from "@chase-sets/bounded-context-module";
import { createDurableJobLaneRunners } from "@chase-sets/platform-runtime/worker-jobs";
import {
  createScheduledJobRunner,
  type WorkerJobInput,
  type WorkerJobLogger,
} from "@chase-sets/platform-runtime/worker-jobs";
import type { InventoryServices } from "@chase-sets/inventory/server";
import type { PricingServices } from "./services";
import { listingCommandInput, listingCommandRefusal, type MarketplaceServices } from "@chase-sets/marketplace/server";
import { PricingListingRefusedError } from "../../features/recommendations/api/runtime";
import type { RepricingEngineServices } from "../../features/repricing-engine/api/runtime";

export function createPricingDurableJobRetentionTasks(
  services: unknown,
  window: () => { completedBefore: Date; limit: number },
): readonly (() => Promise<number>)[] {
  const pricing = services as PricingServices | undefined;
  const tasks: Array<() => Promise<number>> = [];
  if (pricing?.recommendations?.pruneRecommendationJobRetention) {
    tasks.push(() => pricing.recommendations!.pruneRecommendationJobRetention!(window()));
  }
  return tasks;
}

export function readPricingDurableWorkflowStatuses(services: unknown) {
  const pricing = services as PricingServices | undefined;
  return [
    pricing?.recommendations?.getRecommendationWorkUnitSummary?.().then((summary) => ({
      workflowName: "pricing.recommendations",
      summary,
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

export function createPricingEvaluatedDecisionRecoveryRunners({
  services,
  controlPlane,
  logger,
}: Pick<WorkerJobInput<unknown>, "services" | "controlPlane" | "logger">): readonly WorkerRunner[] {
  const authority = isPricingServices(services.pricing) ? services.pricing.evaluationAuthority : undefined;
  if (!authority) return [];
  const name = "pricing.evaluated-decision-recovery";
  return [
    createScheduledJobRunner(name, 60_000, controlPlane, () =>
      authority.recoverExpiredDecisions((requestId, error) => {
        logger.error("Pricing Evaluated Decision recovery failed.", { type: name, requestId, error });
      }),
    ),
  ];
}

type CreatePricingMarketRollupsCloserRunnersConfig = Readonly<{ marketRollupsCloserIntervalMs: number | null }>;
export function createPricingMarketRollupsCloserRunners({
  services,
  config: input,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreatePricingMarketRollupsCloserRunnersConfig>,
  "services" | "config" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const pricing = isPricingServices(services.pricing) ? services.pricing : undefined;
  const runDailyRollupCloser = pricing?.marketRollups?.runDailyRollupCloser;
  const runners: WorkerRunner[] = [];
  if (runDailyRollupCloser && input.marketRollupsCloserIntervalMs) {
    runners.push(
      createScheduledJobRunner(
        "pricing.market-rollups-closer",
        input.marketRollupsCloserIntervalMs,
        controlPlane,
        async () => {
          const result = await runDailyRollupCloser({ limit: 500 });
          logger.info("Pricing market-rollups closer completed.", {
            type: "pricing.market-rollups-closer",
            result,
          });
          return (
            result.rollupDaysRecomputed + result.marketStateSnapshotsRecomputed + result.productAggregatesRecomputed
          );
        },
      ),
    );
  }
  return runners;
}

/**
 * Pricing's other recurring passes, one scheduled job each: every pass keeps its own lease and schedule, so one that
 * fails does not stop the others and each can move to another host by itself. They share the rollup closer's interval.
 */
export function createPricingMaintenanceRunners({
  services,
  config: input,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreatePricingMarketRollupsCloserRunnersConfig>,
  "services" | "config" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const pricing = isPricingServices(services.pricing) ? services.pricing : undefined;
  const intervalMs = input.marketRollupsCloserIntervalMs;
  if (!pricing || !intervalMs) return [];
  const pass = <T>(name: string, run: () => Promise<T>, processed: (result: T) => number) =>
    createScheduledJobRunner(name, intervalMs, controlPlane, async () => {
      const result = await run();
      logger.info("Pricing maintenance pass completed.", { type: name, result });
      return processed(result);
    });
  return [
    pass(
      "pricing.market-estimates-closer",
      () => pricing.marketEstimates.runMarketPriceEstimateCloser({ limit: 500 }),
      (result) => result.estimatesPublished,
    ),
    pass(
      "pricing.demand-curve-closer",
      () => pricing.demandCurves.runDemandCurveCloser({ limit: 500 }),
      (result) => result.built + result.superseded,
    ),
    pass(
      "pricing.repricing-drift-sweep",
      () => pricing.repricingEngine.enqueueDailyDriftSweep({ limit: 500 }),
      (enqueued) => enqueued,
    ),
    pass(
      "pricing.repricing-activity-digest",
      () => pricing.runRepricingActivityDigest(),
      () => 0,
    ),
    pass(
      "pricing.forecast-grading",
      () => pricing.forecastLedger.runForecastGrading(),
      (result) => result.scopesGraded,
    ),
  ];
}

type CreatePricingJobRunnersConfig = Readonly<{
  pricingRepricingDryRunJobLaneCount: number;
  workerId: string;
  leaseTtlMs: number;
  pricingRecommendationJobLaneCount: number;
  pricingRecommendationJobWorkflowMaxActiveClaims: number;
  pricingRecommendationJobMaxActiveClaimsPerJob: number;
  pricingRepricingEvaluationJobLaneCount: number;
}>;
export function createPricingJobRunners({
  services,
  config: input,
  logger,
}: Pick<WorkerJobInput<CreatePricingJobRunnersConfig>, "services" | "config" | "logger">): readonly WorkerRunner[] {
  const pricing = services.pricing as PricingServices | undefined;
  const marketplace = services.marketplace as MarketplaceServices | undefined;
  const processNextRecommendationJob = pricing?.recommendations?.processNextRecommendationJob;
  const processNextEvaluationJob = pricing?.repricingEngine?.processNextEvaluationJob;
  const processNextDryRunJob = pricing?.repricingEngine?.processNextDryRunJob;

  if (!processNextRecommendationJob && !processNextEvaluationJob && !processNextDryRunJob) {
    return [];
  }

  return [
    ...(processNextDryRunJob
      ? createDurableJobLaneRunners({
          workflowName: "pricing.repricing-dry-run-jobs",
          laneCount: input.pricingRepricingDryRunJobLaneCount,
          runLane: async (lane) => ({
            processed: await processNextDryRunJob({
              claimOwnerId: `${input.workerId}:${lane.laneName}`,
              claimTtlMs: input.leaseTtlMs * 4,
              signal: lane.runnerContext?.signal,
              throwIfLeaseLost: lane.runnerContext?.throwIfLeaseLost,
            }),
            lastGlobalPosition: "0" as never,
          }),
        })
      : []),
    ...(processNextRecommendationJob && marketplace?.listings
      ? createDurableJobLaneRunners({
          workflowName: "pricing.recommendation-jobs",
          laneCount: input.pricingRecommendationJobLaneCount,
          runLane: async (lane) => ({
            processed: await processNextRecommendationJob({
              claimOwnerId: `${input.workerId}:${lane.laneName}`,
              claimTtlMs: input.leaseTtlMs * 4,
              workflowMaxActiveClaims: input.pricingRecommendationJobWorkflowMaxActiveClaims,
              jobMaxActiveClaims: input.pricingRecommendationJobMaxActiveClaimsPerJob,
              laneName: lane.laneName,
              marketplaceListingGatewayForAccount: (accountId) => ({
                applyBulkListingPriceUpdates: async (body) => ({
                  items: await marketplace.listings!.applyBulkListingPriceUpdates!(
                    {
                      accountId: accountId as never,
                      ...body,
                      updates: body.updates.map((update) =>
                        listingCommandInput("listing.update-price", {
                          ...update,
                          idempotencyKey: update.idempotencyKey ?? "",
                        }),
                      ),
                    },
                    sellerSystemContext(accountId),
                  ),
                }),
                createListing: async (body) => {
                  const result = await marketplace.listings!.createListing!(
                    listingCommandInput("listing.create", {
                      accountId: accountId as never,
                      ...body,
                      listingIdOverride: body.listingIdOverride as never,
                    }),
                    sellerSystemContext(accountId),
                  ).catch((error: unknown) => {
                    const refusal = listingCommandRefusal(error);
                    throw refusal === null ? error : new PricingListingRefusedError(refusal);
                  });
                  return {
                    id: result.listingId,
                    listing_id: result.listingId,
                  };
                },
                readListing: async (listingId) => {
                  const listing = await marketplace.listings!.loadOwnedListing!({ listingId, accountId });
                  return listing && { ...listing.state, version: listing.version };
                },
              }),
              onUnconfirmed: (error) =>
                logger.warn("Pricing could not confirm an applied recommendation.", {
                  type: "pricing.recommendation-jobs",
                  error,
                }),
              onJobFailed: (error, { jobId, action }) =>
                logger.error("A Pricing recommendation job failed.", {
                  type: "pricing.recommendation-jobs",
                  jobId,
                  action,
                  error,
                }),
              signal: lane.runnerContext?.signal,
              throwIfLeaseLost: lane.runnerContext?.throwIfLeaseLost,
            }),
            lastGlobalPosition: "0" as never,
          }),
        })
      : []),
    ...(processNextEvaluationJob && marketplace?.listings
      ? createDurableJobLaneRunners({
          workflowName: "pricing.repricing-evaluation-jobs",
          laneCount: input.pricingRepricingEvaluationJobLaneCount,
          runLane: async (lane) => ({
            processed: await processRepricingEvaluationJob(
              processNextEvaluationJob,
              {
                claimOwnerId: `${input.workerId}:${lane.laneName}`,
                claimTtlMs: input.leaseTtlMs * 4,
                marketplaceGatewayForAccount: (accountId) => ({
                  readListing: async (listingId) => {
                    const listing = await marketplace.listings!.loadOwnedListing!({ listingId, accountId });
                    return listing && { ...listing.state, version: listing.version };
                  },
                  applyBulkListingPriceUpdates: async (body) => ({
                    items: await marketplace.listings!.applyBulkListingPriceUpdates!(
                      {
                        accountId,
                        ...body,
                        updates: body.updates.map((update) =>
                          listingCommandInput("listing.update-price", {
                            ...update,
                            idempotencyKey: update.idempotencyKey ?? body.batchId ?? "",
                          }),
                        ),
                      },
                      sellerSystemContext(accountId),
                    ),
                  }),
                  pauseListing: (listingId, body) =>
                    marketplace.listings!.pauseListing!(
                      listingCommandInput("listing.pause", { accountId, listingId, ...body }),
                      sellerSystemContext(accountId),
                    ),
                  publishListing: (listingId, body) =>
                    marketplace.listings!.publishListing!(
                      listingCommandInput("listing.publish", { accountId, listingId, ...body }),
                      sellerSystemContext(accountId),
                    ),
                }),
                signal: lane.runnerContext?.signal,
                throwIfLeaseLost: lane.runnerContext?.throwIfLeaseLost,
              },
              logger,
            ),
            lastGlobalPosition: "0" as never,
          }),
        })
      : []),
  ];
}

type CreateBulkRepriceIngestionJobRunnersConfig = Readonly<{
  pricingBulkRepriceJobLaneCount: number;
  workerId: string;
  leaseTtlMs: number;
  pricingBulkRepriceJobWorkflowMaxActiveClaims: number;
  pricingBulkRepriceJobMaxActiveClaimsPerJob: number;
}>;
export function createBulkRepriceIngestionJobRunners({
  services,
  config: input,
  logger,
}: Pick<
  WorkerJobInput<CreateBulkRepriceIngestionJobRunnersConfig>,
  "services" | "config" | "logger"
>): readonly WorkerRunner[] {
  const pricing = services.pricing as PricingServices | undefined;
  const marketplace = services.marketplace as MarketplaceServices | undefined;
  const inventory = services.inventory as InventoryServices | undefined;
  const processNextBulkRepriceJob = pricing?.bulkRepriceIngestion?.processNextBulkRepriceJob;

  if (!processNextBulkRepriceJob || !marketplace?.listings || !inventory?.importBatches) {
    return [];
  }

  return createDurableJobLaneRunners({
    workflowName: "pricing.bulk-reprice-jobs",
    laneCount: input.pricingBulkRepriceJobLaneCount,
    runLane: async (lane) => ({
      processed: await processNextBulkRepriceJob({
        claimOwnerId: `${input.workerId}:${lane.laneName}`,
        claimTtlMs: input.leaseTtlMs * 4,
        workflowMaxActiveClaims: input.pricingBulkRepriceJobWorkflowMaxActiveClaims,
        jobMaxActiveClaims: input.pricingBulkRepriceJobMaxActiveClaimsPerJob,
        laneName: lane.laneName,
        marketplaceListingGatewayForAccount: (accountId) => ({
          applyBulkListingPriceUpdates: async (body) => ({
            items: await marketplace.listings!.applyBulkListingPriceUpdates!(
              {
                accountId,
                ...body,
                updates: body.updates.map((update) =>
                  listingCommandInput("listing.update-price", {
                    ...update,
                    idempotencyKey: update.idempotencyKey ?? body.batchId ?? "",
                  }),
                ),
              },
              sellerSystemContext(accountId),
            ),
          }),
        }),
        inventorySkuGatewayForAccount: (accountId) => ({
          resolveSellerSkusToInventoryItems: (sellerSkus) =>
            inventory.importBatches!.resolveAccountSkuMappingsToInventoryItems!({
              accountId: accountId as `acc_${string}`,
              sellerSkus,
            }),
        }),
        onJobFailed: (error, { jobId }) =>
          logger.error("A Pricing bulk price job failed.", { type: "pricing.bulk-reprice-jobs", jobId, error }),
        onJobRetried: (error, { jobId, attempt }) =>
          logger.warn("A Pricing bulk price job will be tried again.", {
            type: "pricing.bulk-reprice-jobs",
            jobId,
            attempt,
            error,
          }),
        signal: lane.runnerContext?.signal,
        throwIfLeaseLost: lane.runnerContext?.throwIfLeaseLost,
      }),
      lastGlobalPosition: "0" as never,
    }),
  });
}

export function processRepricingEvaluationJob(
  processNext: RepricingEngineServices["processNextEvaluationJob"],
  input: Parameters<RepricingEngineServices["processNextEvaluationJob"]>[0],
  logger: Pick<WorkerJobLogger, "info">,
): Promise<number> {
  return processNext({
    ...input,
    onSpiralBreakerTrip: (trip) => logger.info("pricing.repricing-spiral-breaker.tripped", { ...trip }),
  });
}

function sellerSystemContext(accountId: string) {
  return { ...SYSTEM_CONTEXT, audit: { ...SYSTEM_CONTEXT.audit, forAccountId: accountId as never } };
}
function isPricingServices(value: unknown): value is PricingServices {
  return typeof value === "object" && value !== null && "priceSignals" in value && "marketRollups" in value;
}
