import { describe, expect, it, vi } from "vitest";
import type { PlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import {
  createBulkRepriceIngestionJobRunners,
  createPricingJobRunners,
  createPricingMaintenanceRunners,
  createPricingMarketRollupsCloserRunners,
} from "./worker-jobs";

function pricingServices() {
  return {
    priceSignals: {},
    marketRollups: {
      runDailyRollupCloser: vi.fn(async () => ({
        rollupDaysRecomputed: 1,
        marketStateSnapshotsRecomputed: 2,
        productAggregatesRecomputed: 3,
      })),
    },
    marketEstimates: { runMarketPriceEstimateCloser: vi.fn(async () => ({ estimatesPublished: 4 })) },
    demandCurves: { runDemandCurveCloser: vi.fn(async () => ({ built: 5, superseded: 6 })) },
    repricingEngine: { enqueueDailyDriftSweep: vi.fn(async () => 7) },
    runRepricingActivityDigest: vi.fn(async () => undefined),
    forecastLedger: { runForecastGrading: vi.fn(async () => ({ scopesGraded: 8 })) },
  };
}

function jobInput(pricing: unknown, marketRollupsCloserIntervalMs: number | null = 300_000) {
  const claimScheduledRunner = vi.fn(async () => true);
  const recordScheduledRunnerCompleted = vi.fn(async () => undefined);
  return {
    services: { pricing },
    config: { marketRollupsCloserIntervalMs },
    controlPlane: { claimScheduledRunner, recordScheduledRunnerCompleted } as unknown as PlatformControlPlane,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
}

describe("Pricing maintenance jobs", () => {
  it("runs the rollup closer without the other passes", async () => {
    const pricing = pricingServices();
    const [runner] = createPricingMarketRollupsCloserRunners(jobInput(pricing));

    await expect(runner!.runOnce()).resolves.toMatchObject({ processed: 6 });

    expect(pricing.marketRollups.runDailyRollupCloser).toHaveBeenCalledExactlyOnceWith({ limit: 500 });
    expect(pricing.marketEstimates.runMarketPriceEstimateCloser).not.toHaveBeenCalled();
    expect(pricing.demandCurves.runDemandCurveCloser).not.toHaveBeenCalled();
    expect(pricing.repricingEngine.enqueueDailyDriftSweep).not.toHaveBeenCalled();
    expect(pricing.runRepricingActivityDigest).not.toHaveBeenCalled();
    expect(pricing.forecastLedger.runForecastGrading).not.toHaveBeenCalled();
  });

  it("gives each other pass its own job, claimed and completed under its own name", async () => {
    const pricing = pricingServices();
    const input = jobInput(pricing);
    const processed: Record<string, number> = {};
    for (const runner of createPricingMaintenanceRunners(input)) {
      processed[runner.name] = (await runner.runOnce()).processed;
      expect(input.controlPlane.claimScheduledRunner).toHaveBeenLastCalledWith({
        runnerName: runner.name,
        intervalMs: 300_000,
      });
      expect(input.controlPlane.recordScheduledRunnerCompleted).toHaveBeenLastCalledWith({ runnerName: runner.name });
    }

    expect(processed).toEqual({
      "pricing.market-estimates-closer": 4,
      "pricing.demand-curve-closer": 11,
      "pricing.repricing-drift-sweep": 7,
      "pricing.repricing-activity-digest": 0,
      "pricing.forecast-grading": 8,
    });
    expect(pricing.marketEstimates.runMarketPriceEstimateCloser).toHaveBeenCalledExactlyOnceWith({ limit: 500 });
    expect(pricing.demandCurves.runDemandCurveCloser).toHaveBeenCalledExactlyOnceWith({ limit: 500 });
    expect(pricing.repricingEngine.enqueueDailyDriftSweep).toHaveBeenCalledExactlyOnceWith({ limit: 500 });
    expect(pricing.runRepricingActivityDigest).toHaveBeenCalledOnce();
    expect(pricing.forecastLedger.runForecastGrading).toHaveBeenCalledOnce();
    expect(pricing.marketRollups.runDailyRollupCloser).not.toHaveBeenCalled();
  });

  it("keeps a failing pass from stopping the others or being recorded as complete", async () => {
    const pricing = pricingServices();
    pricing.marketEstimates.runMarketPriceEstimateCloser.mockRejectedValue(new Error("synthetic estimate failure"));
    const input = jobInput(pricing);
    const results = await Promise.allSettled(createPricingMaintenanceRunners(input).map((runner) => runner.runOnce()));

    expect(results.map(({ status }) => status)).toEqual([
      "rejected",
      "fulfilled",
      "fulfilled",
      "fulfilled",
      "fulfilled",
    ]);
    expect(input.controlPlane.recordScheduledRunnerCompleted).not.toHaveBeenCalledWith({
      runnerName: "pricing.market-estimates-closer",
    });
    expect(input.controlPlane.recordScheduledRunnerCompleted).toHaveBeenCalledTimes(4);
  });

  it("registers nothing without Pricing or an interval", () => {
    expect(createPricingMaintenanceRunners(jobInput(undefined))).toEqual([]);
    expect(createPricingMaintenanceRunners(jobInput(pricingServices(), null))).toEqual([]);
  });
});

describe("Pricing recommendation jobs", () => {
  it("logs the error that stopped a job, which the seller only reads in plain words", async () => {
    const error = new Error("synthetic job failure");
    const processNextRecommendationJob = vi.fn(
      async ({ onJobFailed }: { onJobFailed: (error: unknown, job: unknown) => void }) => {
        onJobFailed(error, { jobId: "job_1", action: "apply" });
        return 1;
      },
    );
    const { logger } = jobInput({});
    const [runner] = createPricingJobRunners({
      services: { pricing: { recommendations: { processNextRecommendationJob } }, marketplace: { listings: {} } },
      config: {
        workerId: "worker",
        leaseTtlMs: 1_000,
        pricingRepricingDryRunJobLaneCount: 1,
        pricingRecommendationJobLaneCount: 1,
        pricingRecommendationJobWorkflowMaxActiveClaims: 1,
        pricingRecommendationJobMaxActiveClaimsPerJob: 1,
        pricingRepricingEvaluationJobLaneCount: 1,
      },
      logger,
    });

    await expect(runner!.runOnce()).resolves.toMatchObject({ processed: 1 });
    expect(logger.error).toHaveBeenCalledExactlyOnceWith("A Pricing recommendation job failed.", {
      type: "pricing.recommendation-jobs",
      jobId: "job_1",
      action: "apply",
      error,
    });
  });

  it("logs the error that stopped a bulk price job", async () => {
    const error = new Error("synthetic job failure");
    const processNextBulkRepriceJob = vi.fn(
      async ({ onJobFailed }: { onJobFailed: (error: unknown, job: unknown) => void }) => {
        onJobFailed(error, { jobId: "job_1" });
        return 1;
      },
    );
    const { logger } = jobInput({});
    const [runner] = createBulkRepriceIngestionJobRunners({
      services: {
        pricing: { bulkRepriceIngestion: { processNextBulkRepriceJob } },
        marketplace: { listings: {} },
        inventory: { importBatches: {} },
      },
      config: {
        workerId: "worker",
        leaseTtlMs: 1_000,
        pricingBulkRepriceJobLaneCount: 1,
        pricingBulkRepriceJobWorkflowMaxActiveClaims: 1,
        pricingBulkRepriceJobMaxActiveClaimsPerJob: 1,
      },
      logger,
    });

    await expect(runner!.runOnce()).resolves.toMatchObject({ processed: 1 });
    expect(logger.error).toHaveBeenCalledExactlyOnceWith("A Pricing bulk price job failed.", {
      type: "pricing.bulk-reprice-jobs",
      jobId: "job_1",
      error,
    });
  });
});
