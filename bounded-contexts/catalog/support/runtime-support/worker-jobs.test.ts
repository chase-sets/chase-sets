import { afterEach, describe, expect, it, vi } from "vitest";
import { composeWorkerJobs } from "@chase-sets/platform-runtime/worker-jobs";
import { contextManifest, module as catalog } from "../../index";
import {
  DISPLAY_IDENTITY_SOURCE_PROJECTIONS,
  resolveCatalogItemDisplayIdentity,
} from "../../features/catalog-items/read-model/display-identity";
import { readCatalogDurableWorkflowStatuses } from "./worker-jobs";

type Input = Parameters<typeof catalog.workerJobFactories.createCatalogDisplayIdentityRecomputeRunners>[0] &
  Parameters<typeof catalog.workerJobFactories.createCatalogProductMeasureSweepRunners>[0] &
  Parameters<typeof catalog.workerJobFactories.createCatalogProviderScopeRefreshRunners>[0] &
  Parameters<typeof catalog.workerJobFactories.createCatalogBulkJobRunners>[0];
const JOB_ID = "catalog.display-identity-recompute";
const entry = { contextName: "catalog", manifest: contextManifest, module: catalog };
const aliasHealth = {
  pending: 2,
  running: 0,
  completed: 3,
  pendingWithError: 0,
  oldestPendingAt: "2026-12-24 11:00:00+00",
  latestFailureMessage: null as string | null,
};
const health = {
  itemAliases: aliasHealth,
  referenceRecordAliases: { ...aliasHealth, pending: 1 },
  pending: 4,
  running: 1,
  completed: 9,
  pendingWithError: 0,
  oldestPendingAt: "2026-12-24 12:00:00+00",
  lastCompletedAt: "2026-12-24 11:59:00+00" as string | null,
  latestFailureMessage: null as string | null,
};
const batch = {
  selected: 3,
  processed: 2,
  changed: 1,
  unchanged: 1,
  missing: 1,
  postponed: 0,
  failed: 0,
  newFailures: 0,
};
const itemAliasBatch = { ...batch, processed: 4, missing: 0 };
const referenceRecordAliasBatch = { ...batch, processed: 5, missing: 0 };
const allBatches = { itemAliases: itemAliasBatch, referenceRecordAliases: referenceRecordAliasBatch };
const nothingDone = { ...batch, processed: 0, changed: 0, unchanged: 0, missing: 0 };
const currentProjection = {
  projectionName: "catalog-item-projection",
  targetContextName: "catalog",
  caughtUp: true,
  revisionStale: false,
  state: "caught-up",
  outstandingEventCount: "0",
  blockedStreamCount: 0,
};
const currentProjections = DISPLAY_IDENTITY_SOURCE_PROJECTIONS.map((projectionName) => ({
  ...currentProjection,
  projectionName: projectionName as string,
}));

function setup(
  options: Readonly<{
    enabled?: boolean;
    batch?: typeof batch;
    itemAliasBatch?: typeof batch;
    health?: typeof health;
    projections?: readonly (typeof currentProjection)[];
  }> = {},
) {
  const claimedPasses = vi.fn();
  const process = vi.fn(async (_context: unknown, pass: { sourcesAreCurrent: () => Promise<boolean> }) => {
    if (!(await pass.sourcesAreCurrent())) return nothingDone;
    claimedPasses();
    return options.batch ?? batch;
  });
  const processItemAliases = vi.fn(async () => options.itemAliasBatch ?? itemAliasBatch);
  const processReferenceRecordAliases = vi.fn(async () => referenceRecordAliasBatch);
  const { itemAliases, referenceRecordAliases, ...displayHealth } = options.health ?? health;
  let projections = options.projections ?? currentProjections;
  const recordScheduledRunnerCompleted = vi.fn(async () => undefined);
  const claimScheduledRunner = vi.fn(async () => true);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const services = {
    catalog: {
      items: {
        processDisplayIdentityRecomputeBatch: process,
        getDisplayIdentityRecomputeHealth: async () => displayHealth,
      },
      catalogAliases: {
        processCatalogItemAliasRecomputeBatch: processItemAliases,
        processReferenceRecordAliasRecomputeBatch: processReferenceRecordAliases,
        getCatalogItemAliasRecomputeHealth: async () => itemAliases,
        getReferenceRecordAliasRecomputeHealth: async () => referenceRecordAliases,
      },
    },
  };
  const projectionGroups = projections.map((status, index) => ({
    projectionName: status.projectionName,
    targetContextName: status.targetContextName,
    subscriptionRunners: [],
    refreshStatus: async () => projections[index],
    getStatus: () => projections[index],
  }));
  const input = {
    services,
    runtime: { services, mountedContexts: [], projectionGroups, subscriptionRunners: [] },
    config: {
      catalogDisplayIdentityRecomputeEnabled: options.enabled ?? true,
      catalogProviderScopeRefreshIntervalMs: null,
    },
    controlPlane: { claimScheduledRunner, recordScheduledRunnerCompleted },
    logger,
  } as unknown as Input;
  const runnerFor = (profile: "landing" | "proof" | "public") =>
    composeWorkerJobs([entry], input, profile).scheduled.find(({ name }) => name === JOB_ID);
  const setProjections = (next: readonly (typeof currentProjection)[]) => {
    projections = next;
  };
  const readStatus = async () =>
    (await Promise.all(readCatalogDurableWorkflowStatuses(services.catalog))).find(
      (status) => status?.workflowName === JOB_ID,
    )?.summary;
  return {
    runnerFor,
    process,
    processItemAliases,
    processReferenceRecordAliases,
    claimedPasses,
    setProjections,
    readStatus,
    claimScheduledRunner,
    recordScheduledRunnerCompleted,
    logger,
  };
}

describe("Catalog product measure sweep job", () => {
  const SWEEP_JOB = "catalog.product-measure-sweep";
  const swept = { checked: 50, resolved: 3, failed: 0, lastError: null as string | null };
  const projectionsAt = (behind?: string) =>
    ["catalog-item-projection", "catalog-blueprint-projection", "catalog-dimension-projection"].map(
      (projectionName) => ({
        ...currentProjection,
        projectionName,
        ...(projectionName === behind ? { caughtUp: false, state: "behind", outstandingEventCount: "7" } : {}),
      }),
    );

  function setupSweep(result = swept, projections = projectionsAt()) {
    const sweepProductMeasures = vi.fn(
      async (_context: unknown, options: { sourcesAreCurrent: () => Promise<boolean> }) =>
        (await options.sourcesAreCurrent()) ? result : { ...swept, checked: 0, resolved: 0 },
    );
    const controlPlane = {
      claimScheduledRunner: vi.fn(async () => true),
      recordScheduledRunnerCompleted: vi.fn(async () => undefined),
    };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const services = { catalog: { productMeasures: { sweepProductMeasures } } };
    const projectionGroups = projections.map((status) => ({
      projectionName: status.projectionName,
      targetContextName: status.targetContextName,
      subscriptionRunners: [],
      refreshStatus: async () => status,
      getStatus: () => status,
    }));
    const input = {
      services,
      runtime: { services, mountedContexts: [], projectionGroups, subscriptionRunners: [] },
      config: {},
      controlPlane,
      logger,
    } as unknown as Input;
    const runnerFor = (profile: "landing" | "proof" | "public") =>
      composeWorkerJobs([entry], input, profile).scheduled.find(({ name }) => name === SWEEP_JOB);
    return { runnerFor, sweepProductMeasures, controlPlane, logger };
  }

  it.each(["proof", "public"] as const)("runs one short pass a minute on %s", async (profile) => {
    const job = setupSweep();

    await expect(job.runnerFor(profile)!.runOnce()).resolves.toMatchObject({ processed: 50 });

    expect(job.controlPlane.claimScheduledRunner).toHaveBeenCalledWith({ runnerName: SWEEP_JOB, intervalMs: 60_000 });
    expect(job.sweepProductMeasures).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tenantId: "tnt_identity" }),
      { maxDurationMs: 10_000, sourcesAreCurrent: expect.any(Function) },
    );
    expect(job.logger.info).toHaveBeenCalledExactlyOnceWith("Catalog product measure sweep pass completed.", {
      type: SWEEP_JOB,
      result: swept,
      held: null,
    });
    expect(job.controlPlane.recordScheduledRunnerCompleted).toHaveBeenCalledWith({ runnerName: SWEEP_JOB });
  });

  it("logs nothing when nothing was left to check, and does not run on the landing profile", async () => {
    const job = setupSweep({ ...swept, checked: 0, resolved: 0 });

    await job.runnerFor("proof")!.runOnce();

    expect(job.logger.info).not.toHaveBeenCalled();
    expect(job.runnerFor("landing")).toBeUndefined();
  });

  it.each(["catalog-item-projection", "catalog-blueprint-projection", "catalog-dimension-projection"])(
    "holds and says why while %s is behind",
    async (behind) => {
      const job = setupSweep(swept, projectionsAt(behind));

      await expect(job.runnerFor("proof")!.runOnce()).resolves.toMatchObject({ processed: 0 });

      expect(job.logger.info).toHaveBeenCalledExactlyOnceWith(
        "Catalog product measure sweep pass completed.",
        expect.objectContaining({ held: `${behind}: behind, 7 event(s) outstanding, 0 blocked` }),
      );
    },
  );

  it("logs the outcome, then fails the runner when an item could not be published", async () => {
    const job = setupSweep({ ...swept, failed: 2, lastError: "cat_1: too large" });

    await expect(job.runnerFor("proof")!.runOnce()).rejects.toThrow(
      "Catalog product measure sweep could not publish 2 item(s). Latest: cat_1: too large",
    );

    expect(job.logger.info).toHaveBeenCalledOnce();
    expect(job.controlPlane.recordScheduledRunnerCompleted).not.toHaveBeenCalled();
  });
});

describe("Catalog display identity recompute job", () => {
  it.each(["proof", "public"] as const)(
    "runs one bounded batch of each queue and logs the outcome on %s",
    async (profile) => {
      const job = setup();
      const runner = job.runnerFor(profile);

      expect(runner).toBeDefined();
      await expect(runner!.runOnce()).resolves.toMatchObject({ processed: 12 });

      expect(job.claimScheduledRunner).toHaveBeenCalledWith({ runnerName: JOB_ID, intervalMs: 60_000 });
      expect(job.process).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tenantId: "tnt_identity" }), {
        limit: 50,
        maxDurationMs: 5_000,
        sourcesAreCurrent: expect.any(Function),
      });
      for (const processAliases of [job.processItemAliases, job.processReferenceRecordAliases]) {
        expect(processAliases).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tenantId: "tnt_identity" }), {
          limit: 50,
          maxDurationMs: 2_000,
        });
      }
      expect(job.logger.info).toHaveBeenLastCalledWith("Catalog display identity recompute sweep completed.", {
        type: JOB_ID,
        result: { ...batch, ...allBatches },
        health: { ...health, held: null },
      });
      expect(job.recordScheduledRunnerCompleted).toHaveBeenCalledWith({ runnerName: JOB_ID });
    },
  );

  it("logs the queue once, before the first pass changes it", async () => {
    const job = setup();
    const runner = job.runnerFor("proof")!;
    job.claimedPasses.mockImplementationOnce(() => {
      expect(job.logger.info.mock.calls).toEqual([
        [
          "Catalog display identity recompute queue before the first pass.",
          { type: JOB_ID, health: { ...health, held: null } },
        ],
      ]);
    });

    await runner.runOnce();
    await runner.runOnce();

    expect(job.claimedPasses).toHaveBeenCalledTimes(2);
    expect(job.logger.info).toHaveBeenCalledTimes(3);
  });

  it.each([
    [
      "is behind, as during a replay",
      { caughtUp: false, state: "behind", outstandingEventCount: "12" },
      "behind, 12 event(s) outstanding, 0 blocked",
    ],
    [
      "has a blocked item",
      { caughtUp: false, state: "degraded", blockedStreamCount: 1 },
      "degraded, 0 event(s) outstanding, 1 blocked",
    ],
    [
      "still has to be rebuilt for a new revision",
      { revisionStale: true },
      "waiting for a rebuild, 0 event(s) outstanding, 0 blocked",
    ],
    ["is not mounted here", { projectionName: "another-projection" }, "not mounted in this worker"],
  ])("skips the pass without failing while a source projection %s", async (_case, change, reason) => {
    const job = setup({
      projections: currentProjections.map((projection) =>
        projection.projectionName === "catalog-field-projection" ? { ...projection, ...change } : projection,
      ),
    });

    await expect(job.runnerFor("proof")!.runOnce()).resolves.toMatchObject({ processed: 0 });

    expect(job.claimedPasses).not.toHaveBeenCalled();
    expect(job.processItemAliases).not.toHaveBeenCalled();
    expect(job.processReferenceRecordAliases).not.toHaveBeenCalled();
    expect(job.logger.info.mock.calls).toEqual([
      [
        "Catalog display identity recompute held: a projection it reads is not current.",
        {
          type: JOB_ID,
          health: {
            ...health,
            held: {
              since: expect.any(String),
              checkedAt: expect.any(String),
              reason: `catalog-field-projection: ${reason}`,
            },
          },
        },
      ],
    ]);
    expect(job.recordScheduledRunnerCompleted).toHaveBeenCalledWith({ runnerName: JOB_ID });
  });

  it.each(DISPLAY_IDENTITY_SOURCE_PROJECTIONS)("holds the pass while %s is behind", async (projectionName) => {
    const job = setup({
      projections: currentProjections.map((projection) =>
        projection.projectionName === projectionName ? { ...projection, caughtUp: false, state: "behind" } : projection,
      ),
    });

    await job.runnerFor("proof")!.runOnce();

    expect(job.claimedPasses).not.toHaveBeenCalled();
  });

  it("guards the projection group of every table the resolver reads", async () => {
    const tables = new Set<string>();
    const db = {
      query: async (sql: string) => {
        for (const [, table] of sql.matchAll(/\b(?:FROM|JOIN)\s+([a-z]+_[a-z_]+)/gi)) tables.add(table!);
        return { rows: [], rowCount: 0 };
      },
    };
    await resolveCatalogItemDisplayIdentity(db as never, {
      catalog_item_id: "cat_1",
      title: "Pikachu",
      subtitle: null,
      blueprint_id: null,
      category_ids: [],
      field_values: [{ fieldId: "fld_expansion", value: { referenceId: "ref_base" } }],
    });
    // The event store is the source itself. The job passes the item row in.
    tables.delete("event_store_events");
    tables.add("catalog_items");

    const owners = [...tables].map(
      (table) =>
        contextManifest.projectionGroups.find((group) => (group.ownedTables as readonly string[]).includes(table))
          ?.projectionName ?? `no projection group owns ${table}`,
    );
    expect([...new Set(owners)].sort()).toEqual([...DISPLAY_IDENTITY_SOURCE_PROJECTIONS].sort());
  });

  it("reports how long it has been held and why, until a pass goes through", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T12:00:00.000Z") });
    try {
      const behind = currentProjections.map((projection) => ({ ...projection, caughtUp: false, state: "behind" }));
      const job = setup({ projections: behind });
      const runner = job.runnerFor("proof")!;
      expect(await job.readStatus()).toEqual({ ...health, held: null });

      await runner.runOnce();
      vi.setSystemTime(new Date("2026-12-24T14:30:00.000Z"));
      await runner.runOnce();

      expect(await job.readStatus()).toMatchObject({
        held: {
          since: "2026-12-24T12:00:00.000Z",
          checkedAt: "2026-12-24T14:30:00.000Z",
          reason: expect.stringContaining("catalog-item-projection: behind"),
        },
      });

      job.setProjections(currentProjections);
      await runner.runOnce();
      expect(await job.readStatus()).toEqual({ ...health, held: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it("is off unless switched on and never runs on the landing profile", () => {
    expect(setup({ enabled: false }).runnerFor("proof")).toBeUndefined();
    expect(setup().runnerFor("landing")).toBeUndefined();
  });

  it("does not fail the runner again when items fail the way they did before", async () => {
    const repeatedBatch = { ...batch, processed: 0, missing: 0, failed: 2 };
    const failingHealth = { ...health, pendingWithError: 2, latestFailureMessage: "append refused" };
    const job = setup({ batch: repeatedBatch, health: failingHealth });

    await expect(job.runnerFor("proof")!.runOnce()).resolves.toMatchObject({ processed: 9 });

    expect(job.logger.info).toHaveBeenLastCalledWith("Catalog display identity recompute sweep completed.", {
      type: JOB_ID,
      result: { ...repeatedBatch, ...allBatches },
      health: { ...failingHealth, held: null },
    });
    expect(job.recordScheduledRunnerCompleted).toHaveBeenCalledWith({ runnerName: JOB_ID });
  });

  it("logs the outcome, then fails the runner when items failed in a new way", async () => {
    const failedBatch = { ...batch, processed: 1, failed: 3, newFailures: 2 };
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

    expect(error?.message).toContain("Catalog display identity recompute has 2 new failure(s). Latest failure: xxx");
    expect(error!.message.length).toBeLessThan(700);
    const logged = job.logger.info.mock.lastCall?.[1];
    expect(logged).toMatchObject({ result: failedBatch, health: { pendingWithError: 2 } });
    expect(JSON.stringify(logged).length).toBeLessThan(2000);
    expect(job.recordScheduledRunnerCompleted).not.toHaveBeenCalled();
  });

  it("fails the runner when only an alias queue failed in a new way, and names that queue", async () => {
    const job = setup({
      itemAliasBatch: { ...itemAliasBatch, failed: 1, newFailures: 1 },
      health: { ...health, itemAliases: { ...aliasHealth, latestFailureMessage: "y".repeat(5000) } },
    });

    const failure = job.runnerFor("proof")!.runOnce();

    await expect(failure).rejects.toThrow(
      /^Catalog item alias recompute has 1 new failure\(s\)\. Latest failure: y{500}$/,
    );
    expect(job.processReferenceRecordAliases).toHaveBeenCalledOnce();
    expect(job.recordScheduledRunnerCompleted).not.toHaveBeenCalled();
  });

  it("reports queue health on the worker status surface", async () => {
    expect(await setup().readStatus()).toEqual({ ...health, held: null });
  });
});

describe("source observation bulk job lane", () => {
  function lane(
    processNextBulkReviewJob: (input: { signal?: AbortSignal; promotionReaderWait?: unknown }) => Promise<number>,
    leaseTtlMs = 30_000,
  ) {
    const runner = catalog.workerJobFactories
      .createCatalogBulkJobRunners({
        services: { catalog: { sourceObservations: { processNextBulkReviewJob } } },
        config: {
          workerId: "worker-1",
          leaseTtlMs,
          sourceObservationBulkJobLaneCount: 1,
          sourceObservationBulkJobWorkflowMaxActiveClaims: 1,
          sourceObservationBulkJobMaxActiveClaimsPerJob: 1,
        },
      } as unknown as Input)
      .find((candidate) => candidate.name.includes("source-observation-bulk-jobs"));
    if (!runner) throw new Error("The source observation bulk job lane is missing.");
    return runner;
  }
  const context = (signal: AbortSignal) => ({ signal, throwIfLeaseLost: () => undefined }) as never;

  afterEach(() => {
    vi.useRealTimers();
  });

  it("goes on with one unit after another until none is left", async () => {
    let active = 0;
    let left = 5;
    const processNext = vi.fn(async () => {
      active += 1;
      expect(active).toBe(1);
      await Promise.resolve();
      active -= 1;
      return left-- > 0 ? 1 : 0;
    });

    const result = await lane(processNext).runOnce(context(new AbortController().signal));

    expect(result.processed).toBe(5);
    expect(processNext).toHaveBeenCalledTimes(6);
  });

  it("gives every lane the one wait for the readers, made from what the host reads", async () => {
    const readCatalogPromotionReaderLag = vi.fn(async () => [
      {
        targetContextName: "discovery",
        projectionName: "search",
        eventsBehind: 1_001n,
        checkpoint: "40",
        rebuilding: false,
      },
    ]);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const waits: unknown[] = [];
    const processNext = vi.fn(async (input: { promotionReaderWait?: unknown }) => {
      waits.push(input.promotionReaderWait);
      return 0;
    });
    const lanes = catalog.workerJobFactories
      .createCatalogBulkJobRunners({
        services: { catalog: { sourceObservations: { processNextBulkReviewJob: processNext } } },
        config: { workerId: "worker-1", leaseTtlMs: 30_000, sourceObservationBulkJobLaneCount: 2 },
        ports: { readCatalogPromotionReaderLag },
        logger,
      } as unknown as Input)
      .filter((candidate) => candidate.name.includes("source-observation-bulk-jobs"));

    for (const lane of lanes) await lane.runOnce(context(new AbortController().signal));

    expect(waits).toHaveLength(2);
    expect(waits[0]).toBe(waits[1]);
    const wait = waits[0] as { claimed(): void; holds(): Promise<boolean> };
    expect(readCatalogPromotionReaderLag).not.toHaveBeenCalled();
    wait.claimed();
    expect(await wait.holds()).toBe(true);
    expect(logger.info).toHaveBeenCalledOnce();
  });

  it("waits for no reader where the host reads none", async () => {
    const processNext = vi.fn(async (_input: { promotionReaderWait?: unknown }) => 0);

    await lane(processNext).runOnce(context(new AbortController().signal));

    expect(processNext.mock.calls[0]![0].promotionReaderWait).toBeUndefined();
  });

  it("asks once when there is nothing to do", async () => {
    const processNext = vi.fn(async () => 0);

    expect((await lane(processNext).runOnce(context(new AbortController().signal))).processed).toBe(0);
    expect(processNext).toHaveBeenCalledTimes(1);
  });

  it.each([
    { leaseTtlMs: 30_000, units: 4 },
    { leaseTtlMs: 1_000, units: 1 },
  ])("starts no further unit once the pass is over (lease $leaseTtlMs ms)", async ({ leaseTtlMs, units }) => {
    vi.useFakeTimers();
    const processNext = vi.fn(async () => {
      vi.advanceTimersByTime(500);
      return 1;
    });

    const result = await lane(processNext, leaseTtlMs).runOnce(context(new AbortController().signal));

    expect(result.processed).toBe(units);
    expect(processNext).toHaveBeenCalledTimes(units);
  });

  it("stops between two units when the lane is told to stop", async () => {
    const stop = new AbortController();
    const processNext = vi.fn(async () => {
      if (processNext.mock.calls.length === 2) stop.abort();
      return 1;
    });

    expect((await lane(processNext).runOnce(context(stop.signal))).processed).toBe(2);
    expect(processNext).toHaveBeenCalledTimes(2);
  });

  it("leaves an unexpected error to the runner loop", async () => {
    const processNext = vi.fn(async () => {
      if (processNext.mock.calls.length === 2) throw new Error("database unavailable");
      return 1;
    });

    await expect(lane(processNext).runOnce(context(new AbortController().signal))).rejects.toThrow(
      "database unavailable",
    );
    expect(processNext).toHaveBeenCalledTimes(2);
  });
});
