import { describe, expect, it, vi } from "vitest";
import { composeWorkerJobs } from "@chase-sets/platform-runtime/worker-jobs";
import { contextManifest, module as catalog } from "../../index";
import { readCatalogDurableWorkflowStatuses } from "./worker-jobs";

const JOB_ID = "catalog.display-identity-recompute";
const entry = { contextName: "catalog", manifest: contextManifest, module: catalog };
const health = {
  pending: 4,
  running: 1,
  completed: 9,
  pendingWithError: 0,
  oldestPendingAt: "2026-12-24 12:00:00+00",
  latestFailureMessage: null as string | null,
};
const batch = { selected: 3, processed: 2, changed: 1, unchanged: 1, missing: 1, failed: 0 };

function setup(options: Readonly<{ enabled?: boolean; batch?: typeof batch; health?: typeof health }> = {}) {
  type Input = Parameters<typeof catalog.workerJobFactories.createCatalogDisplayIdentityRecomputeRunners>[0] &
    Parameters<typeof catalog.workerJobFactories.createCatalogProviderScopeRefreshRunners>[0] &
    Parameters<typeof catalog.workerJobFactories.createCatalogBulkJobRunners>[0];
  const process = vi.fn(async () => options.batch ?? batch);
  const recordScheduledRunnerCompleted = vi.fn(async () => undefined);
  const claimScheduledRunner = vi.fn(async () => true);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const services = {
    catalog: {
      items: {
        processDisplayIdentityRecomputeBatch: process,
        getDisplayIdentityRecomputeHealth: async () => options.health ?? health,
      },
    },
  };
  const input = {
    services,
    config: {
      catalogDisplayIdentityRecomputeEnabled: options.enabled ?? true,
      catalogProviderScopeRefreshIntervalMs: null,
    },
    controlPlane: { claimScheduledRunner, recordScheduledRunnerCompleted },
    logger,
  } as unknown as Input;
  const runnerFor = (profile: "landing" | "proof" | "public") =>
    composeWorkerJobs([entry], input, profile).scheduled.find(({ name }) => name === JOB_ID);
  return { runnerFor, process, claimScheduledRunner, recordScheduledRunnerCompleted, logger, services };
}

describe("Catalog display identity recompute job", () => {
  it.each(["proof", "public"] as const)("runs one bounded batch and logs its outcome on %s", async (profile) => {
    const job = setup();
    const runner = job.runnerFor(profile);

    expect(runner).toBeDefined();
    await expect(runner!.runOnce()).resolves.toMatchObject({ processed: 3 });

    expect(job.claimScheduledRunner).toHaveBeenCalledWith({ runnerName: JOB_ID, intervalMs: 60_000 });
    expect(job.process).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tenantId: "tnt_identity" }), {
      limit: 50,
      maxDurationMs: 5_000,
    });
    expect(job.logger.info).toHaveBeenLastCalledWith("Catalog display identity recompute sweep completed.", {
      type: JOB_ID,
      result: batch,
      health,
    });
    expect(job.recordScheduledRunnerCompleted).toHaveBeenCalledWith({ runnerName: JOB_ID });
  });

  it("logs the queue once, before the first pass changes it", async () => {
    const job = setup();
    const runner = job.runnerFor("proof")!;
    job.process.mockImplementationOnce(async () => {
      expect(job.logger.info.mock.calls).toEqual([
        ["Catalog display identity recompute queue before the first pass.", { type: JOB_ID, health }],
      ]);
      return batch;
    });

    await runner.runOnce();
    await runner.runOnce();

    expect(job.process).toHaveBeenCalledTimes(2);
    expect(job.logger.info).toHaveBeenCalledTimes(3);
  });

  it("is off unless switched on and never runs on the landing profile", () => {
    expect(setup({ enabled: false }).runnerFor("proof")).toBeUndefined();
    expect(setup().runnerFor("landing")).toBeUndefined();
  });

  it("logs the outcome, then fails the runner when items failed", async () => {
    const failedBatch = { ...batch, processed: 1, failed: 2 };
    const job = setup({
      batch: failedBatch,
      health: { ...health, pendingWithError: 2, latestFailureMessage: "x".repeat(5000) },
    });

    const error = await job
      .runnerFor("proof")!
      .runOnce()
      .then(
        () => undefined,
        (reason: unknown) => reason as Error,
      );

    expect(error?.message).toContain("Catalog display identity recompute failed for 2 item(s). Latest failure: xxx");
    expect(error!.message.length).toBeLessThan(700);
    const logged = job.logger.info.mock.lastCall?.[1];
    expect(logged).toMatchObject({ result: failedBatch, health: { pendingWithError: 2 } });
    expect(JSON.stringify(logged).length).toBeLessThan(1200);
    expect(job.recordScheduledRunnerCompleted).not.toHaveBeenCalled();
  });

  it("reports queue health on the worker status surface", async () => {
    const statuses = await Promise.all(readCatalogDurableWorkflowStatuses(setup().services.catalog));

    expect(statuses).toContainEqual({ workflowName: JOB_ID, summary: health });
  });
});
