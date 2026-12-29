import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgPoolClient, PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createPostgresDurableJobStore } from "@chase-sets/platform-runtime/durable-job-store";
import { createPostgresDurableJobWorkUnitStore } from "@chase-sets/platform-runtime/durable-job-work-units";
import { module as catalogModule } from "../../../index";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import { seedContext as context } from "../../../support/seed-support/context";
import type { CatalogIntegrationRolloutControlPolicy } from "../api/governance/catalog-integration-rollout-controls";
import {
  buildApp,
  context as routeContext,
  mutableProfileStore,
  viewOnlyActor,
} from "../api/route-modules/route-test-harness";
import { createSourceObservationBulkReviewJobRuntime } from "../api/source-observation-bulk-review-job-runtime";
import {
  summarizePromotionOutcomes,
  summarizeReapplyOutcomes,
  toSourceObservationBulkJobEventSnapshot,
} from "../api/source-observation-job-serialization";
import {
  staticCatalogProviderIntegrationProfileVersions,
  type BulkSourceObservationProgress,
  type BulkSourceObservationPromotionOutcome,
  type SourceObservationBulkJob,
  type SourceObservationBulkJobPayload,
  type SourceObservationBulkJobResult,
  type SourceObservationBulkWorkUnitPayload,
  type SourceObservationBulkWorkUnitResult,
} from "../api/source-observation-runtime-contracts";
import { surfacePath, surfaceServices } from "./primary-workbench-surface-fixtures";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["catalog"] as const;

const range = (count: number) => Array.from({ length: count }, (_, index) => index);
const ids = (count: number) => range(count).map((index) => `obs_${String(index).padStart(3, "0")}`);

const deferred = (observationId: string): BulkSourceObservationPromotionOutcome => ({
  observationId,
  status: "deferred",
  catalogItemId: null,
  reason: null,
});

const promoted = (observationId: string): BulkSourceObservationPromotionOutcome => ({
  observationId,
  status: "promoted",
  catalogItemId: `cat_${observationId}`,
  reason: null,
});

type Defer = (observationId: string) => Promise<BulkSourceObservationPromotionOutcome>;

const tables = {
  jobsTable: "catalog_source_observation_bulk_review_jobs",
  eventsTable: "catalog_source_observation_bulk_review_job_events",
  notifyChannel: "catalog_source_observation_durable_job_events",
};

function storesOn(db: PgQueryable) {
  return {
    jobStore: createPostgresDurableJobStore<
      SourceObservationBulkJobPayload,
      BulkSourceObservationProgress,
      SourceObservationBulkJobResult,
      SourceObservationBulkJob
    >(db, tables, { eventSnapshot: toSourceObservationBulkJobEventSnapshot }),
    workUnitStore: createPostgresDurableJobWorkUnitStore<
      SourceObservationBulkJobPayload,
      BulkSourceObservationProgress,
      SourceObservationBulkJobResult,
      SourceObservationBulkWorkUnitPayload,
      SourceObservationBulkWorkUnitResult,
      SourceObservationBulkJob
    >(
      db,
      { ...tables, workUnitsTable: "catalog_source_observation_bulk_review_work_units" },
      {
        workflowName: "catalog.source-observation-bulk-review",
        eventSnapshot: toSourceObservationBulkJobEventSnapshot,
      },
    ),
  };
}

// The job, its units and its events are the real ones on PostgreSQL. Only what a
// unit does to its observation is replaced.
describeDb("the progress of a bulk review of source observations (db)", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      contextNames,
      "catalog_bulk_review_job_progress",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
    pool = pools.catalog;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pool.query(catalogModule.schemaSql);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  const servicesDoing = (defer: Defer = async (id) => deferred(id), db: PgTransactionalPool = pool) => {
    const { jobStore, workUnitStore } = storesOn(db);
    return createSourceObservationBulkReviewJobRuntime({
      deps: { db } as unknown as CatalogRuntimeDeps,
      profileVersions: staticCatalogProviderIntegrationProfileVersions,
      rolloutControlPolicy: { assertAllowed: () => undefined } as unknown as CatalogIntegrationRolloutControlPolicy,
      bulkReviewJobStore: jobStore,
      bulkReviewWorkUnitStore: workUnitStore,
      bulkReviewStoresIn: (client) => storesOn({ query: client.query.bind(client) }),
      commandHandlerIn: () => (async () => undefined) as never,
      promotionReapply: {
        // With a command, a unit ends in the transaction that would store its event.
        planObservationReview: async ({ observationId }: { observationId: string }) => ({
          name: null,
          outcome: await defer(observationId),
          command: {},
        }),
        promoteObservationIds: async ({ observationIds }: { observationIds: readonly string[] }) =>
          summarizePromotionOutcomes(1, [promoted(observationIds[0]!)]),
        reapplyObservationIds: async ({ observationIds }: { observationIds: readonly string[] }) =>
          summarizeReapplyOutcomes(1, [
            { observationId: observationIds[0]!, status: "reapplied", catalogItemId: null, reason: null },
          ]),
      } as never,
    }).services;
  };
  const run = (claimOwnerId: string, defer?: Defer, claimTtlMs = 60_000, db?: PgTransactionalPool) =>
    servicesDoing(defer, db).processNextBulkReviewJob({
      claimOwnerId,
      claimTtlMs,
      workflowMaxActiveClaims: 2,
      jobMaxActiveClaims: 2,
    });
  const enqueue = (
    observationIds: readonly string[],
    action: "defer" | "reapply" | "promote" = "defer",
    by = context,
  ) =>
    servicesDoing().enqueueBulkReviewJob({
      action,
      observationIds,
      reapplyProfileMode: action === "reapply" ? "original-source-profile" : null,
      context: by,
    });
  const read = async (jobId: string) => (await servicesDoing().getBulkReviewJob(jobId, context))!;
  const outcomeIds = (job: SourceObservationBulkJob) => job.result?.outcomes.map((outcome) => outcome.observationId);
  const snapshotsOf = async (jobId: string) =>
    (
      await pool.query<{ snapshot: SourceObservationBulkJob }>(
        "SELECT snapshot FROM catalog_source_observation_bulk_review_job_events WHERE job_id = $1 ORDER BY sequence",
        [jobId],
      )
    ).rows.map(({ snapshot }) => snapshot);

  it.each(["defer", "reapply"] as const)(
    "stores as much for the last unit of a %s as for the first, and the complete result once",
    async (action) => {
      const job = await enqueue(ids(60), action);
      for (const _ of range(60)) expect(await run("owner_a")).toBe(1);

      const completed = await read(job.jobId);
      expect(completed).toMatchObject({
        status: "completed",
        observationIds: ids(60),
        progress: { phase: "completed", completed: 60, total: 60 },
        result: { requested: 60, failed: 0, ...(action === "defer" ? { deferred: 60 } : { reapplied: 60 }) },
      });
      expect(outcomeIds(completed)).toEqual(ids(60));

      const snapshots = await snapshotsOf(job.jobId);
      expect(snapshots[0]).toMatchObject({ status: "queued", observationIds: ids(60), result: null });
      expect(snapshots.at(-1)).toEqual(completed);
      const running = snapshots.slice(1, -1);
      expect(
        running.every(
          ({ status, observationIds, result }) =>
            status === "running" && observationIds.length === 0 && result === null,
        ),
      ).toBe(true);
      expect(new Set(running.map((snapshot) => snapshot.progress.completed))).toEqual(new Set(range(60)));
      const sizes = running.slice(1).map((snapshot) => JSON.stringify(snapshot).length);
      // One digit more in `completed`.
      expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
    },
  );

  it("reads the other units only when it ends the last one", async () => {
    await enqueue(ids(4));
    let reads = 0;
    const counting: PgTransactionalPool = {
      query: pool.query.bind(pool),
      connect: async () => {
        const client = (await pool.connect()) as PgPoolClient;
        const query = (async (text: string, values?: readonly unknown[]) => {
          if (text.includes("ORDER BY created_at ASC, unit_id ASC")) reads += 1;
          return client.query(text, values);
        }) as PgPoolClient["query"];
        return { query, release: client.release.bind(client) };
      },
    };
    for (const soFar of [0, 0, 0, 1]) {
      expect(await run("owner_a", undefined, undefined, counting)).toBe(1);
      expect(reads).toBe(soFar);
    }
  });

  it("counts a unit once, by the worker that ends it", async () => {
    const job = await enqueue(ids(3));
    let finishLate = () => {};
    const late = new Promise<void>((resolve) => (finishLate = resolve));
    const slow = run(
      "owner_slow",
      async (id) => {
        await late;
        return deferred(id);
      },
      20,
    );
    await vi.waitFor(async () => {
      expect((await servicesDoing().getBulkReviewWorkUnitSummary({ jobId: job.jobId })).expiredClaims).toBe(1);
    });

    expect(await run("owner_b")).toBe(1);
    expect((await read(job.jobId)).progress).toMatchObject({ completed: 1, total: 3 });
    finishLate();
    expect(await slow).toBe(0);
    expect((await read(job.jobId)).progress).toMatchObject({ completed: 1, total: 3 });

    // A unit given back has not ended.
    expect(await run("owner_c", async () => Promise.reject(new Error("Lost lease synthetic handoff")))).toBe(0);
    expect((await read(job.jobId)).progress).toMatchObject({ completed: 1, total: 3 });

    for (const completed of [2, 3]) {
      expect(await run("owner_d")).toBe(1);
      expect((await read(job.jobId)).progress).toMatchObject({ completed, total: 3 });
    }
    const completed = await read(job.jobId);
    expect(completed).toMatchObject({ status: "completed", result: { requested: 3, deferred: 3, failed: 0 } });
    expect(outcomeIds(completed)).toEqual(ids(3));
  });

  it("leaves one complete result when its last two units end at the same moment", async () => {
    const job = await enqueue(ids(3));
    expect(await run("owner_a")).toBe(1);

    let release = () => {};
    const together = new Promise<void>((resolve) => (release = resolve));
    let started = 0;
    const last: Defer = async (id) => {
      started += 1;
      await together;
      return deferred(id);
    };
    const holder = await pool.connect();
    let ending: Promise<number[]> | undefined;
    try {
      ending = Promise.all([run("owner_b", last), run("owner_c", last)]);
      await vi.waitFor(() => expect(started).toBe(2));
      // Both have ended their unit before either may write to the job.
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM catalog_source_observation_bulk_review_jobs WHERE job_id = $1 FOR UPDATE", [
        job.jobId,
      ]);
      release();
      await vi.waitFor(
        async () => {
          const blocked = await pool.query(
            "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
          );
          expect(blocked.rows).toHaveLength(2);
        },
        { timeout: 10_000, interval: 50 },
      );
    } finally {
      await holder.query("COMMIT");
      holder.release();
    }
    expect(await ending).toEqual([1, 1]);

    const completed = await read(job.jobId);
    expect(completed).toMatchObject({
      status: "completed",
      progress: { completed: 3, total: 3 },
      result: { requested: 3, deferred: 3 },
    });
    expect(outcomeIds(completed)).toEqual(ids(3));
    expect((await snapshotsOf(job.jobId)).filter(({ status }) => status === "completed")).toHaveLength(1);
  });

  it.each([
    ["in the middle", 1],
    ["last", 2],
  ])("stays right when a worker of an earlier release ends the unit %s", async (_name, before) => {
    const job = await enqueue(ids(3));
    for (const _ of range(before)) expect(await run("owner_a")).toBe(1);
    const { workUnitStore } = storesOn(pool);
    const { claim } = await workUnitStore.claimNext({
      claimOwnerId: "owner_old",
      claimTtlMs: 60_000,
      workflowMaxActiveClaims: 1,
      jobMaxActiveClaims: 1,
      jobKinds: ["defer"],
    });
    // It counted every unit each time, and stored what became of them so far.
    const ended = ids(before + 1);
    const last = before === 2;
    expect(
      await workUnitStore.recordTerminal({
        jobId: job.jobId,
        unitId: claim!.unit.unitId,
        claimOwnerId: claim!.claimOwnerId,
        claimToken: claim!.claimToken,
        state: "completed",
        unitResult: deferred(claim!.unit.unitId),
        errorMessage: null,
        parentProgress: {
          phase: last ? "completed" : "processing",
          completed: ended.length,
          total: 3,
          currentName: null,
          status: "deferred",
        },
        parentResult: summarizePromotionOutcomes(3, ended.map(deferred)),
        completeJob: last,
      }),
    ).toBe("recorded");
    for (const _ of range(2 - before)) expect(await run("owner_b")).toBe(1);

    const completed = await read(job.jobId);
    expect(completed).toMatchObject({
      status: "completed",
      progress: { completed: 3, total: 3 },
      result: { requested: 3, deferred: 3 },
    });
    expect(outcomeIds(completed)).toEqual(ids(3));
  });

  it("keeps every outcome when the last unit fails", async () => {
    const job = await enqueue(ids(3));
    for (const _ of range(2)) expect(await run("owner_a")).toBe(1);
    expect(await run("owner_a", async () => Promise.reject(new Error("Synthetic failure.")))).toBe(1);

    const completed = await read(job.jobId);
    expect(completed).toMatchObject({
      status: "completed",
      progress: { completed: 3, total: 3, status: "failed" },
      result: { requested: 3, deferred: 2, failed: 1 },
    });
    expect(completed.result?.outcomes).toEqual([
      ...ids(2).map(deferred),
      { observationId: ids(3)[2], status: "failed", catalogItemId: null, reason: "Deferral failed." },
    ]);
  });

  it("keeps the outcomes an old job stored before it had units", async () => {
    const job = await enqueue(ids(3));
    await pool.query(
      `UPDATE catalog_source_observation_bulk_review_jobs
       SET progress = jsonb_set(jsonb_set(progress, '{completed}', '1'), '{total}', '4'), result = $2::jsonb
       WHERE job_id = $1`,
      [job.jobId, JSON.stringify(summarizePromotionOutcomes(4, [deferred("obs_carried")]))],
    );

    for (const completed of [2, 3, 4]) {
      expect(await run("owner_a")).toBe(1);
      expect((await read(job.jobId)).progress).toMatchObject({ completed, total: 4 });
    }
    const completed = await read(job.jobId);
    expect(completed).toMatchObject({ status: "completed", result: { requested: 4, deferred: 4 } });
    expect(outcomeIds(completed)).toEqual(["obs_carried", ...ids(3)]);
  });

  // A job stores two events per observation, so 50 observations are more than 100 events.
  it.each([49, 50])(
    "shows what became of a promotion of %i observations on the outcome route and the workbench",
    async (count) => {
      const job = await enqueue(ids(count), "promote", routeContext);
      const { getBulkReviewJob, getBulkReviewPromotionOutcome } = servicesDoing();
      const app = buildApp(
        surfaceServices({ getBulkReviewJob, getBulkReviewPromotionOutcome }),
        mutableProfileStore(),
        viewOnlyActor,
      );
      const outcome = async () => {
        const response = await app.request(`/source-observations/bulk-jobs/${job.jobId}/outcome`);
        return { status: response.status, body: await response.json() };
      };
      const workbench = async () => {
        const response = await app.request(
          surfacePath("daily", `/catalog/integrations?jobId=${job.jobId}&section=promotion-result`),
        );
        expect(response.status).toBe(200);
        return (await response.json()).readModel.promotionResult;
      };

      for (const _ of range(count - 1)) expect(await run("owner_a")).toBe(1);
      expect(await outcome()).toEqual({ status: 202, body: { outcome: null } });
      expect(await workbench()).toBeNull();

      expect(await run("owner_a")).toBe(1);
      const last = (
        await pool.query<{ sequence: number; created_at: Date }>(
          `SELECT sequence, created_at FROM catalog_source_observation_bulk_review_job_events
           WHERE job_id = $1 AND snapshot->>'status' = 'completed'`,
          [job.jobId],
        )
      ).rows;
      expect(last).toHaveLength(1);
      const sequence = Number(last[0]!.sequence);
      expect(await outcome()).toEqual({
        status: 200,
        body: {
          outcome: {
            outcomeId: `${job.jobId}:${sequence}`,
            jobId: job.jobId,
            eventSequence: sequence,
            terminalState: "completed",
            requested: count,
            promoted: count,
            skipped: 0,
            failed: 0,
            outcomes: ids(count).map(promoted),
            errorMessage: null,
            recordedAt: last[0]!.created_at.toISOString(),
          },
        },
      });
      expect(await workbench()).toMatchObject({
        resultId: `${job.jobId}:${sequence}`,
        status: "completed",
        requestedCount: count,
        promotedCount: count,
      });
    },
  );
});
